import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { createRouteTable } from "@0xp/panio/hal";

import type { Diagnostic, ProjectOptions } from "#compiler";
import { PUBLIC_DIRECTORY, type WebFile, type WebProblem, bundleWeb, publicDirectory } from "#web";

import { ConfigError } from "./config.ts";
import type { Project } from "./types.ts";

type HttpInput = NonNullable<ProjectOptions["http"]>;
type Asset = HttpInput["assets"][number];

export interface DiscoveryOptions {
  readonly virtualFiles?: ProjectOptions["virtualFiles"];
  readonly includeBytes?: boolean;
}

interface Discovery {
  readonly http: HttpInput;
  readonly problems: readonly Diagnostic[];
}

/** A file to serve. */
interface Content {
  /** Relative to the root of the server. */
  readonly name: string;
  readonly file: string;
  readonly rawBytes: number;
  /** Only builds need them. */
  readonly bytes?: Uint8Array<ArrayBuffer>;
}

const FORMER_PUBLIC = "src/public";
const SCRIPT = /\.[jt]sx?$/u;
const IGNORED_SCRIPT = new RegExp(
  String.raw`^${PUBLIC_DIRECTORY}/|(?:^|/)(?:node_modules|\.[^/]+)/|\.(?:test|spec)\.[jt]sx?$`,
  "u",
);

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

export async function filesUnder(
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

function assetsOf({ name, file, rawBytes, bytes }: Content): Asset[] {
  const contentType = MIME[path.posix.extname(name).toLowerCase()] ?? "application/octet-stream";
  const asset = { file, contentType, rawBytes, ...(bytes && representation(bytes)) };
  return urlPaths(name).map((urlPath) => ({ ...asset, urlPath }));
}

async function publicNames(
  root: string,
  directory: string,
  options: DiscoveryOptions,
): Promise<string[]> {
  const names = await filesUnder(root, directory, "**/*", options);
  return names.filter((name) => ![".DS_Store", "Thumbs.db"].includes(path.posix.basename(name)));
}

async function publicAssets(
  { root, config: { web } }: Project,
  options: DiscoveryOptions,
): Promise<Asset[]> {
  const { includeBytes, virtualFiles } = options;
  const directory = publicDirectory(web);
  const assets: Asset[] = [];
  for (const name of await publicNames(root, directory, options)) {
    const file = path.posix.join(directory, name);
    const source = Bun.file(path.join(root, file));
    const raw = await assetBytes(source, virtualFiles?.[file], includeBytes);
    const rawBytes = raw?.length ?? source.size;
    assets.push(...assetsOf({ name, file, rawBytes, ...(includeBytes && raw && { bytes: raw }) }));
  }
  return assets;
}

/** In a fixed order, so that the same sources make the same firmware. */
function bundledAssets(
  files: readonly WebFile[],
  directory: string,
  { includeBytes }: DiscoveryOptions,
): Asset[] {
  const ordered = files.toSorted((a, b) => a.name.localeCompare(b.name));
  return ordered.flatMap(({ name, bytes }) => {
    const file = `${directory}/${name}`;
    return assetsOf({ name, file, rawBytes: bytes.length, ...(includeBytes && { bytes }) });
  });
}

function bundleDiagnostic({ file, line, col, message }: WebProblem): Diagnostic {
  return { file, line, col, code: "WEB_BUNDLE", severity: "error", message };
}

function urlConflicts(bundled: readonly Asset[], served: readonly Asset[]): Diagnostic[] {
  const pages = new Map(bundled.map(({ urlPath, file }) => [urlPath, file]));
  const taken = served.filter(({ urlPath }) => pages.has(urlPath));
  const byFile = Map.groupBy(taken, ({ file }) => file);
  return Array.from(byFile, ([file, assets]): Diagnostic => {
    const urls = assets.map(({ urlPath }) => urlPath);
    const names = [...new Set([file, ...urls.map((url) => pages.get(url))])].join(" and ");
    const message = `${names} are both served at ${urls.join(", ")}`;
    return { file, line: 1, col: 1, code: "ROUTE_CONFLICT", severity: "error", message };
  });
}

/** The browser code in the folder of the pages, without its tests. */
export async function webScripts(
  { root, config: { web } }: Project,
  options: DiscoveryOptions,
): Promise<string[]> {
  const names = await filesUnder(root, web, "**/*.{ts,tsx,js,jsx}", options);
  return names
    .filter((name) => SCRIPT.test(name) && !IGNORED_SCRIPT.test(name))
    .map((name) => path.posix.join(web, name));
}

/** Files that were served before there was a folder for pages would be gone without a word. */
async function requireMoved(
  { root, config: { api, web } }: Project,
  options: DiscoveryOptions,
): Promise<void> {
  const isUsed = [api.path, web].some((name) => `${name}/`.startsWith(`${FORMER_PUBLIC}/`));
  const left = isUsed ? [] : await publicNames(root, FORMER_PUBLIC, options);
  if (left.length > 0) {
    const message = `${FORMER_PUBLIC} is not served, move its files to ${publicDirectory(web)}`;
    throw new ConfigError("CONFIG_INVALID", message);
  }
}

/** Bundles the pages, so it should run once per check or build. */
export async function discoverApi(project: Project, options: DiscoveryOptions): Promise<Discovery> {
  const { root, config } = project;
  const { api, web } = config;
  const { virtualFiles = {} } = options;
  await requireMoved(project, options);
  const [files, served, bundle] = await Promise.all([
    filesUnder(root, api.path, "**/*.ts", options),
    publicAssets(project, options),
    bundleWeb({ projectRoot: root, directory: web, virtualFiles }),
  ]);
  const bundled = bundledAssets(bundle.files, web, options);
  return {
    http: {
      prefix: api.prefix,
      routeFiles: files.filter(isRouteCandidate),
      assets: [...bundled, ...served],
    },
    problems: [...bundle.problems.map(bundleDiagnostic), ...urlConflicts(bundled, served)],
  };
}
