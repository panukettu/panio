import { statSync } from "node:fs";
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

async function filesUnder(root: string, directory: string, pattern: string): Promise<string[]> {
  const cwd = path.join(root, directory);
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    return [];
  }
  const names = await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd, dot: true }));
  return names.map((name) => name.replaceAll("\\", "/"));
}

async function routeFiles(
  { root, config: { api } }: Project,
  { virtualFiles = {} }: DiscoveryOptions,
): Promise<string[]> {
  const saved = await filesUnder(root, api.path, "**/*.ts");
  const prefix = `${api.path}/`;
  const unsaved = Object.keys(virtualFiles)
    .map((file) => path.posix.normalize(file.replaceAll("\\", "/")))
    .filter((file) => file.startsWith(prefix))
    .map((file) => file.slice(prefix.length));
  // HAL applies its private isRouteFile filter. Keep even conflicts until exports are known.
  const { routes, issues } = createRouteTable([...new Set([...saved, ...unsaved])], "");
  return [...routes, ...issues].map(({ file }) => file).toSorted();
}

function urlPaths(name: string): string[] {
  const url = `/${name}`;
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

async function readAsset(
  { root, config: { api } }: Project,
  name: string,
  { includeBytes }: DiscoveryOptions,
): Promise<Asset[]> {
  const file = path.posix.join(api.static, name);
  const source = Bun.file(path.join(root, file));
  const contentType = MIME[path.posix.extname(name).toLowerCase()] ?? "application/octet-stream";
  const raw = includeBytes ? await source.bytes() : undefined;
  const rawBytes = raw?.length ?? source.size;
  const asset = { file, contentType, rawBytes, ...(raw && representation(raw)) };
  return urlPaths(name).map((urlPath) => ({ ...asset, urlPath }));
}

async function staticAssets(project: Project, options: DiscoveryOptions): Promise<Asset[]> {
  const files = await filesUnder(project.root, project.config.api.static, "**/*");
  const names = files.filter(
    (name) => ![".DS_Store", "Thumbs.db"].includes(path.posix.basename(name)),
  );
  const assets: Asset[] = [];
  for (const name of names.toSorted()) {
    assets.push(...(await readAsset(project, name, options)));
  }
  return assets;
}

export async function discoverApi(project: Project, options: DiscoveryOptions): Promise<HttpInput> {
  const [files, assets] = await Promise.all([
    routeFiles(project, options),
    staticAssets(project, options),
  ]);
  return { prefix: project.config.api.prefix, routeFiles: files, assets };
}
