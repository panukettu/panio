import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type PanioEvent, build, check, initProject, size } from "@0xp/panio";

import * as compiler from "#compiler";
import * as web from "#web";

import { linkPanio, linkPreact } from "../link-panio.ts";

type Files = Readonly<Record<string, string>>;

const MOCK_HAL = path.join(import.meta.dir, "../runtime/mock_hal.c");
const PAGE = `<h1>Panio</h1><script type="module" src="./main.ts"></script>`;
const SITE = {
  "node_modules/greeter/package.json": `{ "name": "greeter", "main": "index.js" }`,
  "node_modules/greeter/index.js": `export const greeting = "hello from a package";`,
  "node_modules/greeter/index.d.ts": "export const greeting: string;",
  "src/shared/logo.svg": `<svg xmlns="http://www.w3.org/2000/svg"/>`,
  "src/web/index.html": PAGE,
  "src/web/about/index.html": "<h1>About</h1>",
  "src/web/main.ts": `import { greeting } from "greeter";
import logo from "../shared/logo.svg";
document.title = greeting + logo;`,
  "src/web/unused.ts": "",
  "src/web/public/icon.svg": "<svg/>",
};

let workDir: string;

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-core-web-")));
});

afterAll(async () => rm(workDir, { recursive: true }));

async function project(files: Files): Promise<string> {
  const projectRoot = await mkdtemp(path.join(workDir, "project-"));
  await linkPanio(projectRoot);
  await initProject({ projectRoot, board: "picow", template: "api", installPackages: false });
  for (const [file, text] of Object.entries(files)) {
    await Bun.write(path.join(projectRoot, file), text);
  }
  return projectRoot;
}

test("the bundle of the pages is served next to the public files", async () => {
  const projectRoot = await project(SITE);
  using compiled = spyOn(compiler, "compileProject");
  using bundled = spyOn(web, "bundleWeb");
  const options = { projectRoot, target: "host", hostHalSources: [MOCK_HAL] } as const;
  expect(await build(options)).toMatchObject({ ok: true, diagnostics: [] });
  const assets = compiled.mock.calls[0]?.[0].http?.assets ?? [];
  expect(Object.fromEntries(assets.map(({ urlPath, file }) => [urlPath, file]))).toEqual({
    "/": "src/web/index.html",
    "/index.html": "src/web/index.html",
    "/index.js": "src/web/index.js",
    "/about": "src/web/about/index.html",
    "/about/index.html": "src/web/about/index.html",
    "/_.._/shared/logo.svg": "src/web/_.._/shared/logo.svg",
    "/icon.svg": "src/web/public/icon.svg",
  });
  expect(assets.find(({ urlPath }) => urlPath === "/")?.contentType).toBe(
    "text/html; charset=utf-8",
  );
  const script = assets.find(({ urlPath }) => urlPath === "/index.js");
  const { bytes, encoding } = script ?? {};
  const code = encoding === "gzip" ? Bun.gunzipSync(bytes ?? "") : bytes;
  expect(new TextDecoder().decode(code)).toContain("hello from a package");
  expect(bundled).toHaveBeenCalledTimes(1);

  const { ok, report } = await check({ projectRoot });
  expect({ ok, assets: report?.http?.assets }).toEqual({ ok: true, assets: 7 });
  expect(bundled).toHaveBeenCalledTimes(2);
});

test("pages with similar names keep their own contents in the firmware", async () => {
  const projectRoot = await project({
    "src/web/odd_.._name.html": "<h1>the longer one</h1>",
    "src/web/odd..name.html": "<b>2</b>",
  });
  const options = { projectRoot, target: "host", hostHalSources: [MOCK_HAL] } as const;
  expect(await build(options)).toMatchObject({ ok: true });
  const source = await Bun.file(path.join(projectRoot, "build/picow/app.c")).text();
  const arrays = [...source.matchAll(/ (asset_\d+)\[(\d+)\] /gu)].map(([, ...array]) => array);
  const rows = [...source.matchAll(/\.data = (asset_\d+), \.len = (\d+)/gu)];
  expect(arrays).toHaveLength(2);
  expect(rows.map(([, ...row]) => row)).toEqual(arrays);
});

test("a page and a public file at the same URL are an error that names both", async () => {
  const projectRoot = await project({
    ...SITE,
    "src/web/public/about/index.html": "<h1>Another</h1>",
  });
  const { ok, diagnostics } = await check({ projectRoot });
  expect(ok).toBe(false);
  expect(diagnostics).toEqual([
    {
      file: "src/web/public/about/index.html",
      line: 1,
      col: 1,
      code: "ROUTE_CONFLICT",
      severity: "error",
      message:
        "src/web/public/about/index.html and src/web/about/index.html are both served at /about, /about/index.html",
    },
  ]);
});

test("mistakes in a page have a place, and keep the project from being built", async () => {
  const projectRoot = await project({
    ...SITE,
    "src/web/main.ts": `const step = 1;\n  import { gone } from "./gone.ts";\ndocument.title = gone + step;`,
  });
  const mistake = {
    file: "src/web/main.ts",
    line: 2,
    col: 24,
    code: "WEB_BUNDLE",
    severity: "error",
    message: expect.stringContaining("./gone.ts"),
  } as const;
  const checked = await check({ projectRoot });
  expect(checked).toMatchObject({ ok: false, diagnostics: [mistake] });
  expect(checked).not.toHaveProperty("memory");

  const events: PanioEvent[] = [];
  const failure = { ok: false, code: "COMPILE_FAILED", message: "1 error in the project" };
  const built = await build({ projectRoot }, (event) => void events.push(event));
  expect(built).toMatchObject({ ...failure, diagnostics: [mistake] });
  expect(events).toContainEqual({ type: "diagnostics", diagnostics: [mistake] });
  expect(await Bun.file(path.join(projectRoot, "build/picow/app.c")).exists()).toBe(false);
  expect(await size({ projectRoot })).toMatchObject(failure);

  const virtualFiles = { "src/web/gone.ts": `export const gone = "found";` };
  expect(await check({ projectRoot, virtualFiles })).toMatchObject({ ok: true, diagnostics: [] });
});

test("mistakes in unsaved pages and in the program are reported together", async () => {
  const projectRoot = await project(SITE);
  const { diagnostics } = await check({
    projectRoot,
    virtualFiles: {
      "src/web/main.ts": "let = ;",
      "src/api/hello/route.ts": "export function GET() { const n: number = 'oops'; }",
    },
  });
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ file: "src/web/main.ts", code: "WEB_BUNDLE" }),
  );
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ file: "src/api/hello/route.ts", code: "TS2322" }),
  );
});

test("files left in src/public are an error, not a page that is gone", async () => {
  const projectRoot = await project({ "src/public/.DS_Store": "" });
  expect(await check({ projectRoot })).toMatchObject({ ok: true });
  await Bun.write(path.join(projectRoot, "src/public/index.html"), "home");
  const moved = { code: "CONFIG_INVALID", message: expect.stringContaining("src/web/public") };
  await expect(check({ projectRoot })).rejects.toMatchObject(moved);
  await expect(build({ projectRoot })).rejects.toMatchObject(moved);
  await Bun.write(
    path.join(projectRoot, "panio.config.ts"),
    `export default { board: "picow", web: "src/public" };`,
  );
  const { ok, report } = await check({ projectRoot });
  expect({ ok, assets: report?.http?.assets }).toEqual({ ok: true, assets: 2 });
});

/* ---- Types ---- */

const UI = {
  "src/web/index.html": `<script type="module" src="./main.tsx"></script>`,
  "src/web/main.tsx": `import { render } from "preact";
import { STEP } from "../shared/step.ts";
render(<button onClick={() => alert(STEP)}>{STEP}</button>, document.body);`,
  "src/shared/step.ts": "export const STEP = 1;",
};
const PREACT_CONFIG = `{
  "compilerOptions": {
    "strict": true, "noEmit": true, "module": "Preserve", "types": [], "allowImportingTsExtensions": true,
    "lib": ["ESNext", "DOM"], "jsx": "react-jsx", "jsxImportSource": "preact"
  }
}`;

async function preactProject(files: Files = {}): Promise<string> {
  const projectRoot = await project({ ...UI, "src/web/tsconfig.json": PREACT_CONFIG, ...files });
  await linkPreact(projectRoot);
  return projectRoot;
}

async function places(projectRoot: string, virtualFiles: Files = {}): Promise<string[]> {
  const { diagnostics } = await check({ projectRoot, virtualFiles });
  return diagnostics.map(({ file, line, col, code }) => `${file}:${line}:${col} ${code}`);
}

test("type errors in a page have a place, and keep the project from being built", async () => {
  const projectRoot = await preactProject();
  expect(await check({ projectRoot })).toMatchObject({ ok: true, diagnostics: [] });
  await Bun.write(
    path.join(projectRoot, "src/web/main.tsx"),
    `import { render } from "preact";\nrender(<button disabled={"no"}>1</button>, document.body);`,
  );
  const mistake = {
    file: "src/web/main.tsx",
    line: 2,
    col: 16,
    code: "TS2322",
    severity: "error",
    message: expect.stringContaining("is not assignable to type"),
  } as const;
  const checked = await check({ projectRoot });
  expect(checked).toMatchObject({ ok: false, diagnostics: [mistake] });
  expect(checked).not.toHaveProperty("memory");
  const failure = { ok: false, code: "COMPILE_FAILED", message: "1 error in the project" };
  expect(await build({ projectRoot })).toMatchObject({ ...failure, diagnostics: [mistake] });
  expect(await Bun.file(path.join(projectRoot, "build/picow/app.c")).exists()).toBe(false);
  expect(await size({ projectRoot })).toMatchObject(failure);
});

test("the tsconfig.json of the pages decides, also before it is saved", async () => {
  const projectRoot = await preactProject({
    "src/web/loose.ts": "export function twice(n) { return n * 2; }",
  });
  const config = "src/web/tsconfig.json";
  expect(await places(projectRoot)).toEqual(["src/web/loose.ts:1:23 TS7006"]);
  const loose = PREACT_CONFIG.replace(`"strict": true`, `"strict": false`);
  expect(await places(projectRoot, { [config]: loose })).toEqual([]);
  const partial = PREACT_CONFIG.replace(/\}$/u, `, "include": ["main.tsx"] }`);
  expect(await places(projectRoot, { [config]: partial })).toEqual([]);
  const extended = `{ "extends": "./base.json" }`;
  expect(await places(projectRoot, { [config]: extended, "src/web/base.json": loose })).toEqual([]);
});

test("an invalid tsconfig.json is the only error, at its place", async () => {
  const projectRoot = await preactProject();
  const config = "src/web/tsconfig.json";
  const unknown = `{\n  "compilerOptions": { "jsx": "bogus" }\n}`;
  expect(await places(projectRoot, { [config]: unknown })).toEqual([`${config}:2:31 TS6046`]);
  const missing = `{ "extends": "./gone.json" }`;
  expect(await places(projectRoot, { [config]: missing })).toEqual([`${config}:1:1 TS5083`]);
});

test("pages without a tsconfig.json have the DOM, JSX and imports of assets", async () => {
  const projectRoot = await project({
    "node_modules/react/package.json": `{ "name": "react", "exports": { "./jsx-runtime": { "types": "./jsx.d.ts", "default": "./jsx.js" } } }`,
    "node_modules/react/jsx.js": "export const jsx = (tag) => tag;",
    "node_modules/react/jsx.d.ts":
      "export const jsx: unknown; export namespace JSX { interface IntrinsicElements { b: { children?: string } } }",
    "src/web/index.html": `<script type="module" src="./main.tsx"></script>`,
    "src/web/main.tsx": `import "./style.css";
import { half } from "./half.js";
import logo from "./logo.svg";
document.title = logo.trim() + half(2).toFixed();
document.body.append(String(<b>bold</b>));`,
    "src/web/half.js": "export function half(n) { return n / 2; }",
    "src/web/style.css": "b { color: red }",
    "src/web/logo.svg": "<svg/>",
    "src/web/main.test.ts": `import { test } from "bun:test";`,
    "src/web/public/old.js": "let = ;",
  });
  expect(await places(projectRoot)).toEqual([]);
  const virtualFiles = {
    "src/web/extra.ts": "const n: number = document.title;\nexport const env = process.env;",
  };
  expect(await places(projectRoot, virtualFiles)).toEqual([
    "src/web/extra.ts:1:7 TS2322",
    "src/web/extra.ts:2:20 TS2591",
  ]);
});

test("pages without scripts are not typechecked", async () => {
  const projectRoot = await project({
    "src/web/index.html": "<h1>Panio</h1>",
    "src/web/tsconfig.json": `{ "compilerOptions": { "unknown": 1 } }`,
    "src/web/public/old.ts": "broken",
  });
  expect(await check({ projectRoot })).toMatchObject({ ok: true, diagnostics: [] });
});

test("a mistake in a file of both sides is reported once", async () => {
  const step = "src/shared/step.ts";
  const projectRoot = await preactProject({ [step]: "export const STEP: number = 'one';" });
  const route = "src/api/hello/route.ts";
  const text = await Bun.file(path.join(projectRoot, route)).text();
  await Bun.write(
    path.join(projectRoot, route),
    `import { STEP } from "../../shared/step.ts";\n${text}export const next = STEP + 1;\n`,
  );
  expect(await places(projectRoot)).toEqual([`${step}:1:14 TS2322`]);
});

test("a missing package is not buried under the type errors that it causes", async () => {
  const projectRoot = await project({ ...UI, "src/web/tsconfig.json": PREACT_CONFIG });
  const { diagnostics } = await check({ projectRoot });
  expect(new Set(diagnostics.map(({ code }) => code))).toEqual(new Set(["WEB_BUNDLE"]));
  expect(diagnostics[0]?.message).toContain("bun install");
});

test("elements without types are one error, next to its cause", async () => {
  const projectRoot = await project({
    ...UI,
    "node_modules/preact/package.json": `{ "name": "preact", "exports": { ".": "./index.js", "./jsx-runtime": "./index.js" } }`,
    "node_modules/preact/index.js": "export const render = () => {}, jsx = render, jsxs = render;",
    "src/web/tsconfig.json": PREACT_CONFIG,
    "src/web/main.tsx": `import { render } from "preact";
render(<p><b>1</b><b>2</b><b>3</b></p>);`,
  });
  const found = await places(projectRoot);
  expect(found).toContain("src/web/main.tsx:1:24 TS7016");
  expect(found.filter((place) => place.endsWith("TS7026"))).toHaveLength(1);
});

test("the shared tsconfig of the package types the imports of assets", async () => {
  const names = ["avif", "gif", "ico", "jpeg", "jpg", "mp3", "mp4", "otf", "png", "svg", "ttf"];
  const others = ["wav", "webm", "webp", "woff", "woff2", "txt"];
  const imports = [...names, ...others].map((name, i) => `import a${i} from "./file.${name}";`);
  const urls = imports.map((_, i) => `a${i}`).join(", ");
  const projectRoot = await project({
    ...UI,
    "src/web/tsconfig.json": `{ "extends": "@0xp/panio/tsconfig.web.json", "compilerOptions": { "jsxImportSource": "preact" } }`,
    "src/web/main.tsx": `import "./style.css";
      import styles from "./card.module.css";
      ${imports.join("\n")}
      const urls: string[] = [${urls}];
      document.title = urls.join() + styles["card"];`,
    "src/web/style.css": "h1 { color: teal }",
    "src/web/card.module.css": ".card { color: teal }",
    ...Object.fromEntries([...names, ...others].map((name) => [`src/web/file.${name}`, "x"])),
  });
  expect((await check({ projectRoot })).diagnostics).toEqual([]);
});
