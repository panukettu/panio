import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { bundleWeb } from "#web";

const projects: string[] = [];

afterAll(async () => {
  await Promise.all(projects.map(async (root) => rm(root, { recursive: true })));
});

type Files = Readonly<Record<string, string>>;

async function write(projectRoot: string, files: Files): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([file, text]) =>
      Bun.write(path.join(projectRoot, file), text),
    ),
  );
}

async function project(files: Files): Promise<string> {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "panio-web-"));
  projects.push(projectRoot);
  await write(projectRoot, files);
  return projectRoot;
}

async function scriptOf(projectRoot: string): Promise<string> {
  const { files, problems } = await bundleWeb({ projectRoot, directory: "src/web" });
  expect(problems).toEqual([]);
  const script = files.find(({ name }) => name === "index.js");
  return new TextDecoder().decode(script?.bytes);
}

const DOM = `export const jsx = (tag: string, { children }: { children: string }) =>
  Object.assign(document.createElement(tag), { textContent: children });`;

const APP = {
  "node_modules/dom/package.json": `{ "name": "dom", "exports": { "./jsx-runtime": "./index.ts" } }`,
  "node_modules/dom/index.ts": DOM,
  "src/shared/types.ts": `export type Direction = "left" | "right"; export const STEP = 41 + 1;`,
  "src/web/tsconfig.json": `{ "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "dom" } }`,
  "src/web/index.html": `<!doctype html><html><head><link rel="icon" href="/favicon.ico"><link rel="stylesheet" href="./style.css"></head>
    <body><img src="./dot.svg"><a href="/api/status">status</a><script type="module" src="./main.tsx"></script></body></html>`,
  "src/web/about/index.html": `<h1>About</h1><script>fetch("/api/hello");</script>`,
  "src/web/main.tsx": `import { STEP, type Direction } from "../shared/types.ts";
    const direction: Direction = "left";
    document.body.append(<h1>{direction + STEP}</h1>);`,
  "src/web/style.css": `h1 { color: teal }`,
  "src/web/dot.svg": `<svg xmlns="http://www.w3.org/2000/svg">${"<path/>".repeat(9000)}</svg>`,
  "src/web/unused.ts": `console.log("secret");`,
  "src/web/public/favicon.ico": "icon",
  "src/web/public/old.html": "<h1>as it is</h1>",
};

test("bundles pages with what they use, and leaves links to the server alone", async () => {
  const projectRoot = await project(APP);
  const { files, problems } = await bundleWeb({ projectRoot, directory: "src/web" });
  expect(problems).toEqual([]);
  const texts = new Map(files.map(({ name, bytes }) => [name, new TextDecoder().decode(bytes)]));
  expect([...texts.keys()].toSorted()).toEqual([
    "about/index.html",
    "dot.svg",
    "index.css",
    "index.html",
    "index.js",
  ]);
  const page = texts.get("index.html") ?? "";
  expect(page).toContain('href="/favicon.ico"');
  expect(page).toContain('href="/api/status"');
  expect(page).toContain('src="/index.js"');
  expect(page).toContain('href="/index.css"');
  expect(page).toMatch(/src="\/(?:\.\/)?dot\.svg"/u);
  expect(texts.get("about/index.html")).toContain("/api/hello");
  expect(texts.get("about/index.html")).not.toContain("src=");
  const everything = [...texts.values()].join("\n");
  expect(everything).toContain("createElement");
  expect(everything).not.toContain("secret");
  const types = files.map(({ name, contentType }) => [path.extname(name), contentType]);
  expect(types).toContainEqual([".js", expect.stringContaining("text/javascript")]);
  expect(types).toContainEqual([".css", expect.stringContaining("text/css")]);
});

test("gives the same files for the same sources", async () => {
  const [first, second] = await Promise.all([project(APP), project(APP)]);
  const bundles = await Promise.all(
    [first, second].map(async (projectRoot) => bundleWeb({ projectRoot, directory: "src/web" })),
  );
  expect(bundles[0]?.files.map(({ name }) => name).toSorted()).toEqual([
    "about/index.html",
    "dot.svg",
    "index.css",
    "index.html",
    "index.js",
  ]);
  expect(bundles[0]).toEqual(bundles[1] as never);
});

test("a dependency does not learn where the project is on this computer", async () => {
  const projectRoot = await project({
    "node_modules/where/index.js": "exports.place = [__dirname, __filename].join();",
    "src/web/index.html": `<script type="module" src="./main.ts"></script>`,
    "src/web/main.ts": `import { place } from "where"; document.title = place;`,
  });
  const text = await scriptOf(projectRoot);
  expect(text).toContain("/index.js");
  expect(text).not.toContain(path.basename(projectRoot));
});

test("a project without pages has no bundle", async () => {
  const projectRoot = await project({
    "src/web/public/index.html": "<h1>hi</h1>",
    "src/main.ts": "",
  });
  const empty = { files: [], problems: [] };
  expect(await bundleWeb({ projectRoot, directory: "src/web" })).toEqual(empty);
  expect(await bundleWeb({ projectRoot, directory: "src/missing" })).toEqual(empty);
  const virtualFiles = { "src/missing/index.html": "<h1>not saved yet</h1>" };
  expect(await bundleWeb({ projectRoot, directory: "src/missing", virtualFiles })).toEqual(empty);
});

test("reports each problem with its place", async () => {
  const projectRoot = await project({
    "src/web/index.html": `<script type="module" src="./main.ts"></script>`,
    "src/web/main.ts": `import "./gone.ts";\nimport "nowhere";`,
  });
  const { files, problems } = await bundleWeb({ projectRoot, directory: "src/web" });
  expect(files).toEqual([]);
  expect(problems).toMatchObject([
    { file: "src/web/main.ts", line: 1, message: expect.stringContaining("./gone.ts") },
    { file: "src/web/main.ts", line: 2, message: expect.stringContaining("nowhere") },
  ]);
});

test("unsaved sources win over those on disk", async () => {
  const projectRoot = await project({
    "src/web/index.html": `<script type="module" src="./main.ts"></script>`,
    "src/web/main.ts": `document.title = "old";`,
  });
  const virtualFiles = {
    "src/web/main.ts": `import { title } from "./new.ts"; document.title = title;`,
    "src/web/new.ts": `export const title = "fresh";`,
    "src/web/more.html": "<h1>more</h1>",
  };
  const { files, problems } = await bundleWeb({ projectRoot, directory: "src/web", virtualFiles });
  expect(problems).toEqual([]);
  const text = files.map(({ bytes }) => new TextDecoder().decode(bytes)).join("\n");
  expect(text).toContain("fresh");
  expect(text).not.toContain("old");
  expect(files.map(({ name }) => name)).toContain("more.html");
});

test("finds packages that were installed after a bundle has missed them", async () => {
  const projectRoot = await project({
    "src/web/tsconfig.json": APP["src/web/tsconfig.json"],
    "src/web/index.html": `<script type="module" src="./main.tsx"></script>`,
    "src/web/main.tsx": `import { title } from "@late/title"; document.body.append(<h1>{title}</h1>);`,
  });
  const options = { projectRoot, directory: "src/web" };
  expect((await bundleWeb(options)).problems).toMatchObject([
    { message: expect.stringContaining("@late/title") },
    { message: expect.stringContaining("dom/jsx-runtime") },
  ]);
  for (const [name, manifest, text] of [
    ["@late/title", `{ "exports": "./dist/index.ts" }`, `export const title = "fresh";`],
    ["dom", `{ "exports": { "./jsx-runtime": { "browser": "./dist/index.ts" } } }`, DOM],
  ] as const) {
    const folder = path.join(projectRoot, "node_modules", name);
    await Bun.write(path.join(folder, "package.json"), manifest);
    await Bun.write(path.join(folder, "dist/index.ts"), text);
  }
  const { files, problems } = await bundleWeb(options);
  expect(problems).toEqual([]);
  expect(files.map(({ name }) => name).toSorted()).toEqual(["index.html", "index.js"]);
});

test("follows packages and aliases that change between bundles", async () => {
  const projectRoot = await project({
    "src/web/index.html": `<script type="module" src="./main.ts"></script>`,
    "src/web/main.ts": `import { main } from "main"; import { link } from "link"; import { alias } from "@/alias";
      document.title = main + link + alias;`,
    "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./old/*"] } } }`,
    "old/alias.ts": `export const alias = "old alias";`,
    "new/alias.ts": `export const alias = "new alias";`,
    "node_modules/main/package.json": `{ "main": "dist/old.js" }`,
    "node_modules/main/dist/old.js": `export const main = "old main";`,
    "store/old/index.js": `export const link = "old link";`,
    "store/new/package.json": `{ "main": "new.js" }`,
    "store/new/new.js": `export const link = "new link";`,
  });
  const link = path.join(projectRoot, "node_modules/link");
  await symlink("../store/old", link);
  expect(await scriptOf(projectRoot)).toMatch(/old main.*old link.*old alias/su);

  await rm(link);
  await symlink("../store/new", link);
  await write(projectRoot, {
    "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./new/*"] } } }`,
    "node_modules/main/package.json": `{ "main": "dist/new.js" }`,
    "node_modules/main/dist/new.js": `export const main = "new main";`,
  });
  expect(await scriptOf(projectRoot)).toMatch(/new main.*new link.*new alias/su);
});

test("follows a package that is upgraded while another one is missing", async () => {
  const projectRoot = await project({
    "src/web/index.html": `<script type="module" src="./main.ts"></script>`,
    "src/web/main.ts": `import { title } from "title"; import "late"; document.title = title;`,
    "node_modules/title/package.json": `{ "main": "old.js" }`,
    "node_modules/title/old.js": `export const title = "old title";`,
  });
  const { problems } = await bundleWeb({ projectRoot, directory: "src/web" });
  expect(problems).toMatchObject([{ message: expect.stringContaining("late") }]);
  await write(projectRoot, {
    "node_modules/late/index.js": "",
    "node_modules/title/package.json": `{ "main": "new.js" }`,
    "node_modules/title/new.js": `export const title = "new title";`,
  });
  expect(await scriptOf(projectRoot)).toContain("new title");
});

test("reports imports that Bun leaves in the scripts of a page", async () => {
  const page = `<h1>Panio</h1>
<!-- <script type="module">import "./comment.ts"</script> -->
<script type="module">
  import "./app.ts";
  import { render } from "preact";
</script>
<script>import("../lazy.ts");</script>`;
  const projectRoot = await project({ "src/web/a/index.html": page, "src/web/a/app.ts": "" });
  const { files, problems } = await bundleWeb({ projectRoot, directory: "src/web" });
  expect(files).toEqual([]);
  expect(problems).toMatchObject([
    { file: "src/web/a/index.html", line: 4, col: 10 },
    { file: "src/web/a/index.html", line: 5, col: 26 },
    { file: "src/web/a/index.html", line: 7, col: 16 },
  ]);
  expect(problems[0]?.message).toContain(`<script type="module" src="./app.ts">`);
});

test("keeps scripts in a page whose imports the server or a map can answer", async () => {
  const page = `<script type="importmap">{ "imports": { "lib": "https://example.com/lib.js" } }</script>
<script type="module">import "lib"; import "./mapped.js";</script>
<script type="application/json">import "./data.ts"</script>
<script>fetch("./api/hello");</script>`;
  const projectRoot = await project({
    "src/web/index.html": page,
    "src/web/base.html": `<base href="/sub/"><script type="module">import "./lib.js";</script>`,
    "src/web/public.html": `<script type="module">
import "/app.js"; import "./app.js?v=1"; import "./a%20b.js"; import "https://example.com/a.js";</script>`,
    "src/web/public/app.js": "export {};",
    "src/web/public/a b.js": "export {};",
  });
  const { files, problems } = await bundleWeb({ projectRoot, directory: "src/web" });
  expect(problems).toEqual([]);
  expect(files.map(({ name }) => name)).toEqual(["base.html", "index.html", "public.html"]);
});
