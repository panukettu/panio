import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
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
  const api = { path: "src/routes", static: "src/site", prefix: "/v1" };
  await write({
    "panio.config.json": JSON.stringify({ board: "picow", api }),
    "src/site/v1/blog/index.html": "Blog",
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
    "src/public/index.html": "home",
    "src/public/sub/index.html": "sub",
    "src/public/.well-known/data.json": "{}",
    "src/public/asset.bin": "☀",
    "src/public/.DS_Store": "ignored",
    "src/public/sub/Thumbs.db": "ignored",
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
    file: "src/public/asset.bin",
    contentType: "application/octet-stream",
    rawBytes: 3,
    urlPath: "/asset.bin",
  });
  expect(assets.find(({ urlPath }) => urlPath.endsWith(".json"))?.contentType).toBe(
    "application/json",
  );
});

async function buildSite() {
  using observed = spyOn(compiler, "compileProject");
  const result = await build({
    projectRoot,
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
    "src/public/index.html": html,
    "src/public/app.js": "a()",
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

test("editing HTML changes the ETag and firmware fingerprint even at the same length", async () => {
  const home = "src/public/index.html";
  await write({ [home]: "Panio" });
  const before = await buildSite();
  await write({ [home]: "PANIO" });
  const after = await buildSite();
  expect(after.page?.etag).not.toBe(before.page?.etag);
  expect(after.fingerprint).not.toBe(before.fingerprint);
}, 30_000);
