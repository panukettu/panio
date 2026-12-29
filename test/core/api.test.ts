import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import path from "node:path";

import { build, check } from "@0xp/panio";

import * as compiler from "#compiler";

const MAIN = `import { board } from "@0xp/panio/board";
import { Program } from "@0xp/panio/std";
export const program = new Program(board);`;
const GET = `import { Response } from "@0xp/panio/std/http";
export function GET() { return new Response("ok"); }`;

let projectRoot: string;

async function write(files: Readonly<Record<string, string>>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    await Bun.write(path.join(projectRoot, file), text);
  }
}

beforeEach(async () => {
  projectRoot = await mkdtemp(path.join(import.meta.dir, "api-"));
  await write({ "panio.config.json": '{"board":"picow"}', "src/main.ts": MAIN });
});

afterEach(async () => {
  await rm(projectRoot, { recursive: true });
});

test("combines flat, folder, nested and parameter routes with editor overlays", async () => {
  await write({
    "src/api/user.ts": "broken",
    "src/api/user/list.ts": GET,
    "src/api/user/[id].ts": GET,
    "src/api/_helper.ts": "broken",
    "src/api/_skip/hidden.ts": "broken",
    "src/api/user/user.test.ts": "broken",
    "src/api/other.spec.ts": "broken",
    "src/api/types.d.ts": "broken",
  });
  const virtualFiles = {
    "src/api/user.ts": GET,
    "src/api/user/route.ts": GET,
    "src/api/_draft.ts": "broken",
    "src/api-other/unrelated.ts": "broken",
  };
  using observed = spyOn(compiler, "checkProject");
  const { diagnostics } = await check({ projectRoot, virtualFiles });
  expect(diagnostics.filter(({ severity }) => severity === "error")).toEqual([
    expect.objectContaining({ code: "ROUTE_CONFLICT", file: "src/api/user/route.ts" }),
  ]);
  expect(observed.mock.calls[0]?.[0].http?.routeFiles).toEqual([
    "user.ts",
    "user/[id].ts",
    "user/list.ts",
    "user/route.ts",
  ]);
});

test("typechecks unsaved routes without a directory on disk", async () => {
  const file = "src/api/profile.ts";
  const virtualFiles = {
    [file]: "export function GET() { const n: number = 'oops'; }",
    "src\\api\\draft.ts": "export function POST(req: number) {}",
  };
  const { diagnostics } = await check({ projectRoot, virtualFiles });
  expect(diagnostics).toContainEqual(expect.objectContaining({ file, code: "TS2322" }));
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ file: "src/api/draft.ts", code: "ROUTE_SHAPE" }),
  );
});

test("uses the configured directories and prefix to warn when a route shadows a file", async () => {
  const api = { path: "src/routes", prefix: "/v1" };
  await write({
    "panio.config.json": JSON.stringify({ board: "picow", web: "src/site", api }),
    "src/site/public/v1/blog/index.html": "Blog",
    "src/api/ignored.ts": "broken",
  });
  const file = "src/routes/blog/route.ts";
  const result = await check({ projectRoot, virtualFiles: { [file]: GET } });
  expect(result.ok).toBe(true);
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      severity: "warning",
      file,
      message: expect.stringContaining("/v1/blog"),
    }),
  );
});

test("check passes static metadata, including dotfiles and both index URLs", async () => {
  await write({
    "src/web/public/index.html": "home",
    "src/web/public/sub/index.html": "sub",
    "src/web/public/.well-known/data.json": "{}",
    "src/web/public/asset.bin": "☀",
    "src/web/public/.DS_Store": "ignored",
    "src/web/public/sub/Thumbs.db": "ignored",
  });
  using observed = spyOn(compiler, "checkProject");
  const result = await check({ projectRoot });
  expect(result.ok).toBe(true);
  expect(result.diagnostics).toMatchObject([
    { severity: "warning", message: expect.stringContaining("HttpServer") },
  ]);
  const assets = observed.mock.calls[0]?.[0].http?.assets ?? [];
  expect(assets.map(({ urlPath }) => urlPath).toSorted()).toEqual([
    "/",
    "/.well-known/data.json",
    "/asset.bin",
    "/index.html",
    "/sub",
    "/sub/index.html",
  ]);
  expect(assets.find(({ urlPath }) => urlPath === "/asset.bin")).toEqual({
    file: "src/web/public/asset.bin",
    contentType: "application/octet-stream",
    rawBytes: 3,
    urlPath: "/asset.bin",
  });
  expect(assets.find(({ urlPath }) => urlPath.endsWith(".json"))?.contentType).toBe(
    "application/json",
  );
});

test("check overlays new, edited and empty static files and groups shadow warnings", async () => {
  await write({
    "src/api/[file].ts": GET,
    "src/web/public/api/edit": "old",
    "src/web/public/api/empty": "old",
  });
  const virtualFiles = {
    "src/web/public/api/new": "new",
    "src/web/public/api/edit": "☀☀",
    "src/web/public/api/empty": "",
    "src/web/public-other/wrong": "ignored",
    "src/web/public/../wrong": "ignored",
  };
  using observed = spyOn(compiler, "checkProject");
  const { diagnostics } = await check({ projectRoot, virtualFiles });
  expect(observed.mock.calls[0]?.[0].http?.assets).toMatchObject([
    { urlPath: "/api/edit", rawBytes: 6 },
    { urlPath: "/api/empty", rawBytes: 0 },
    { urlPath: "/api/new", rawBytes: 3 },
  ]);
  const conflicts = diagnostics.filter(({ code }) => code === "ROUTE_CONFLICT");
  expect(conflicts).toMatchObject([{ severity: "warning", file: "src/api/[file].ts" }]);
  for (const name of ["edit", "empty", "new"]) {
    expect(conflicts[0]?.message).toContain(`/api/${name}`);
  }
});

test("match literal route segments against encoded URLs", async () => {
  const names = ["100%", "hello#world", "a%20b"];
  for (const name of names) {
    await write({ [`src/api/${name}.ts`]: GET, [`src/web/public/api/${name}`]: name });
  }
  const { diagnostics } = await check({ projectRoot });
  for (const name of names) {
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "ROUTE_CONFLICT",
        file: `src/api/${name}.ts`,
        message: expect.stringContaining(`/api/${encodeURIComponent(name)}`),
      }),
    );
  }
});

test.skipIf(path.sep !== "/")("keep literal backslashes inside POSIX filenames", async () => {
  const file = String.raw`src/web/public/api/..\other.txt`;
  await write({
    [file]: "inside",
    "src/web/public/api/..%5Cother.txt": "encoded",
    "src/api/..\\other.txt.ts": GET,
    "src/api/..%5Cother.txt.ts": GET,
    "src/other.ts": "broken",
    "src/api/..\\other.ts": GET,
  });
  using observed = spyOn(compiler, "checkProject");
  const { diagnostics } = await check({ projectRoot });
  expect(diagnostics.filter(({ severity }) => severity === "error")).toEqual([]);
  expect(diagnostics.filter(({ code }) => code === "ROUTE_CONFLICT")).toHaveLength(2);
  expect(observed.mock.calls[0]?.[0].http?.assets).toMatchObject([
    { urlPath: "/api/..%255Cother.txt", rawBytes: 7 },
    { file, urlPath: "/api/..%5Cother.txt", rawBytes: 6 },
  ]);
});

test.skipIf(path.sep !== "/")(
  "a static overlay cannot shadow an unrelated source file",
  async () => {
    const virtualFiles = { "src/web/public/..\\main.ts": "this is static content" };
    const { ok } = await check({ projectRoot, virtualFiles });
    expect(ok).toBe(true);
  },
);

async function buildSite(virtualFiles?: Readonly<Record<string, string>>) {
  using observed = spyOn(compiler, "compileProject");
  const result = await build({
    projectRoot,
    ...(virtualFiles && { virtualFiles }),
    target: "host",
    hostHalSources: [path.resolve(import.meta.dir, "../runtime/mock_hal.c")],
  });
  expect(result).toMatchObject({ ok: true });
  const manifest = Bun.file(path.join(projectRoot, "build/picow/manifest.json"));
  const { fingerprint } = await manifest.json();
  const http = observed.mock.calls[0]?.[0].http;
  const page = http?.assets.find(({ urlPath }) => urlPath === "/");
  const script = http?.assets.find(({ urlPath }) => urlPath === "/app.js");
  return { fingerprint, page, script, routeFiles: http?.routeFiles };
}

test("build uses gzip only for smaller representations and keeps identity bytes intact", async () => {
  const html = "<h1>Panio</h1>".repeat(100);
  await write({
    "src/web/public/index.html": html,
    "src/web/public/app.js": "a()",
    "src/api/health.ts": GET,
  });
  const { routeFiles, page, script } = await buildSite();
  expect(routeFiles).toEqual(["health.ts"]);
  expect(page).toMatchObject({
    encoding: "gzip",
    rawBytes: html.length,
    contentType: expect.stringContaining("text/html"),
  });
  expect(page?.etag).toMatch(/^"[0-9a-f]{8}"$/u);
  if (!page?.bytes) {
    throw new Error("Missing HTML bytes");
  }
  expect(new TextDecoder().decode(Bun.gunzipSync(page.bytes))).toBe(html);
  expect(script).toMatchObject({
    encoding: "identity",
    contentType: expect.stringContaining("javascript"),
  });
  expect(new TextDecoder().decode(script?.bytes)).toBe("a()");
}, 30_000);

test("build uses overlay bytes for compression, ETags and empty files", async () => {
  const home = "src/web/public/index.html";
  const script = "src/web/public/app.js";
  await write({ [home]: "saved", [script]: "a()" });
  const before = await buildSite();
  const html = "☀".repeat(100);
  const after = await buildSite({ [home]: html, [script]: "" });
  expect(after.page).toMatchObject({ encoding: "gzip", rawBytes: 300 });
  expect(after.page?.etag).not.toBe(before.page?.etag);
  expect(after.fingerprint).not.toBe(before.fingerprint);
  expect(after.script).toMatchObject({ rawBytes: 0, bytes: new Uint8Array() });
}, 30_000);

test("hash both symlinked API directories and load a directly imported route once", async () => {
  await write({
    "src/main.ts": `${MAIN} import "../endpoints/page.ts";`,
    "endpoints/page.ts": `${GET} import { program } from "../src/main.ts"; program.spawn(async () => {});`,
    "site/index.html": "home",
    "src/web/tsconfig.json": "{}",
  });
  await Promise.all([
    symlink("../endpoints", path.join(projectRoot, "src/api")),
    symlink("../../site", path.join(projectRoot, "src/web/public")),
  ]);
  const result = await check({ projectRoot });
  expect(result.diagnostics.filter(({ severity }) => severity === "error")).toEqual([]);
  expect(result.report?.tasks).toBe(1);
  const before = await buildSite();
  await write({ "site/index.html": "HOME" });
  const edited = await buildSite();
  expect(edited.fingerprint).not.toBe(before.fingerprint);
  await write({ "endpoints/page.ts": GET });
  const changedRoute = await buildSite();
  expect(changedRoute.fingerprint).not.toBe(edited.fingerprint);
}, 30_000);

test("resolve an imported unsaved route under a linked directory", async () => {
  await write({ "src/main.ts": `${MAIN} import "./api/new.ts";`, "endpoints/_helper.ts": "" });
  await symlink("../endpoints", path.join(projectRoot, "src/api"));
  const virtualFiles = {
    "src/api/new.ts": `${GET} import { program } from "../src/main.ts"; program.spawn(async () => {});`,
  };
  const { diagnostics, report } = await check({ projectRoot, virtualFiles });
  expect(diagnostics.filter(({ severity }) => severity === "error")).toEqual([]);
  expect(report?.tasks).toBe(1);
});

test("editing HTML changes the ETag and firmware fingerprint even at the same length", async () => {
  const home = "src/web/public/index.html";
  await write({ [home]: "Panio" });
  const before = await buildSite();
  await write({ [home]: "PANIO" });
  const after = await buildSite();
  expect(after.page?.etag).not.toBe(before.page?.etag);
  expect(after.fingerprint).not.toBe(before.fingerprint);
}, 30_000);
