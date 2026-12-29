import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { WebFile } from "#web";

import type { HttpSite } from "./types.ts";

/** Left behind by file managers. */
export const IGNORED_FILES: readonly string[] = [".DS_Store", "Thumbs.db"];
const INDEX = "index.html";

/** The types that the firmware sends. */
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

export type SiteFile = Pick<WebFile, "bytes" | "contentType">;

async function resolveLinks(file: string): Promise<string | undefined> {
  try {
    return await realpath(file);
  } catch {
    return undefined;
  }
}

/** A directory stands for its `index.html`. */
function fileNames(name: string): readonly [file: string, index: string] {
  return [name, name === "" || name.endsWith("/") ? `${name}${INDEX}` : `${name}/${INDEX}`];
}

/** The firmware has no links, and its names are in the case that they have on the disk. */
async function isServed(file: string): Promise<boolean> {
  try {
    const [target, stats] = await Promise.all([realpath(file), stat(file)]);
    return target === file && stats.isFile() && !IGNORED_FILES.includes(path.basename(file));
  } catch {
    return false;
  }
}

export async function findPublicFile(publicDir: string, name: string): Promise<string | undefined> {
  const root = await resolveLinks(publicDir);
  if (root === undefined) {
    return undefined;
  }
  for (const each of fileNames(name)) {
    const file = `${root}/${each}`.replaceAll("/", path.sep);
    if (await isServed(file)) {
      return file;
    }
  }
  return undefined;
}

function findBundledFile(files: readonly WebFile[], name: string): WebFile | undefined {
  const names = fileNames(name);
  return files.find((file) => names.includes(file.name));
}

function decodeName(pathname: string): string | undefined {
  try {
    return decodeURIComponent(pathname).slice(1);
  } catch {
    return undefined;
  }
}

function contentTypeOf(name: string): string {
  return MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream";
}

/** What a site has at the path of a URL, apart from its routes. */
export async function findFile(
  { pages, publicDir }: HttpSite,
  pathname: string,
): Promise<SiteFile | undefined> {
  const name = decodeName(pathname);
  if (name === undefined) {
    return undefined;
  }
  const bundled = findBundledFile(pages?.().files ?? [], name);
  if (bundled !== undefined) {
    return { bytes: bundled.bytes, contentType: contentTypeOf(bundled.name) };
  }
  const file = publicDir === undefined ? undefined : await findPublicFile(publicDir, name);
  return file === undefined
    ? undefined
    : { bytes: await Bun.file(file).bytes(), contentType: contentTypeOf(file) };
}
