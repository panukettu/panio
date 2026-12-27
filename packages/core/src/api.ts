import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { createRouteTable } from "@0xp/panio/hal";

import type { ProjectOptions } from "#compiler";

import type { Project } from "./types.ts";

type HttpInput = NonNullable<ProjectOptions["http"]>;
type Asset = HttpInput["assets"][number];

export interface DiscoveryOptions {
  readonly virtualFiles?: ProjectOptions["virtualFiles"];
  readonly includeBytes?: boolean;
}

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};

async function diskNames(directory: string, pattern: string): Promise<string[]> {
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    return [];
  }
  const cwd = realpathSync(directory);
  const names = await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd, dot: true }));
  return names
    .filter((name) => realpathSync(path.join(cwd, name)).startsWith(`${cwd}${path.sep}`))
    .map((name) => name.replaceAll(path.sep, "/"));
}

async function filesUnder(
  root: string,
  directory: string,
  pattern: string,
  { virtualFiles = {} }: DiscoveryOptions,
): Promise<string[]> {
  const cwd = path.join(root, directory);
  const saved = await diskNames(cwd, pattern);
  const prefix = `${directory}/`;
  const unsaved = Object.keys(virtualFiles)
    .filter((file) => file.startsWith(prefix))
    .map((file) => file.slice(prefix.length));
  return [...new Set([...saved, ...unsaved])].toSorted();
}

function isRouteCandidate(name: string): boolean {
  // HAL treats backslashes as separators. Keep the disk name and defer conflicts until exports are known.
  const { routes, issues } = createRouteTable([name.replaceAll("\\", "%5C")], "");
  return routes.length + issues.length > 0;
}

function urlPaths(name: string): string[] {
  const url = `/${name.split("/").map(encodeURIComponent).join("/")}`;
  if (!url.endsWith("/index.html")) {
    return [url];
  }
  return [path.posix.dirname(url), url];
}

function representation(raw: Uint8Array<ArrayBuffer>): Pick<Asset, "bytes" | "encoding" | "etag"> {
  const compressed = Bun.gzipSync(raw);
  const bytes = compressed.length < raw.length ? compressed : raw;
  const etag = Bun.hash(bytes).toString(16).padStart(8, "0").slice(-8);
  return { bytes, encoding: bytes === raw ? "identity" : "gzip", etag: `"${etag}"` };
}

async function assetBytes(
  source: Bun.BunFile,
  text: string | undefined,
  includeBytes: boolean | undefined,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (text !== undefined) {
    return new TextEncoder().encode(text);
  }
  return includeBytes ? source.bytes() : undefined;
}

async function readAsset(
  { root, config: { api } }: Project,
  name: string,
  { includeBytes, virtualFiles }: DiscoveryOptions,
): Promise<Asset[]> {
  const file = path.posix.join(api.static, name);
  const source = Bun.file(path.join(root, file));
  const contentType = MIME[path.posix.extname(name).toLowerCase()] ?? "application/octet-stream";
  const raw = await assetBytes(source, virtualFiles?.[file], includeBytes);
  const rawBytes = raw?.length ?? source.size;
  const asset = { file, contentType, rawBytes, ...(includeBytes && raw && representation(raw)) };
  return urlPaths(name).map((urlPath) => ({ ...asset, urlPath }));
}

async function staticAssets(project: Project, options: DiscoveryOptions): Promise<Asset[]> {
  const files = await filesUnder(project.root, project.config.api.static, "**/*", options);
  const names = files.filter(
    (name) => ![".DS_Store", "Thumbs.db"].includes(path.posix.basename(name)),
  );
  const assets: Asset[] = [];
  for (const name of names) {
    assets.push(...(await readAsset(project, name, options)));
  }
  return assets;
}

export async function discoverApi(project: Project, options: DiscoveryOptions): Promise<HttpInput> {
  const { api } = project.config;
  const [files, assets] = await Promise.all([
    filesUnder(project.root, api.path, "**/*.ts", options),
    staticAssets(project, options),
  ]);
  return { prefix: api.prefix, routeFiles: files.filter(isRouteCandidate), assets };
}
