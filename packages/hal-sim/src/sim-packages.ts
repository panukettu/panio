import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { NamedBlob } from "./types.ts";

const EMBEDDED_ROOT = "sim-pkgs";
const READY_MARKER = ".ready";
const HASH_DIGITS = 12;

function isNamedBlob(blob: Blob): blob is NamedBlob {
  return "name" in blob && typeof blob.name === "string";
}

/** The cache root is the one of `@panio/builder`. */
async function installDir(files: readonly NamedBlob[]): Promise<string> {
  const cacheDir = process.env["PANIO_CACHE_DIR"] ?? path.join(homedir(), ".panio", "cache");
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(`\0${file.name}\0${file.size}\0`);
    hash.update(await file.bytes());
  }
  return path.join(cacheDir, EMBEDDED_ROOT, hash.digest("hex").slice(0, HASH_DIGITS));
}

async function isReady(directory: string): Promise<boolean> {
  return Bun.file(path.join(directory, READY_MARKER)).exists();
}

/** Losing the rename to another process is fine, because both extract the same files. */
async function extract(files: readonly NamedBlob[], target: string): Promise<void> {
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(path.join(parent, "extract-"));
  const root = path.join(staging, EMBEDDED_ROOT);
  try {
    await Promise.all(files.map(async (file) => Bun.write(path.join(staging, file.name), file)));
    await Bun.write(path.join(root, READY_MARKER), "");
    await rename(root, target);
  } catch (error) {
    if (!(await isReady(target))) {
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * The directory whose `node_modules` serve projects that have none. Apps cannot import the files
 * embedded in a standalone executable, so those go to the cache.
 */
export async function resolvePackagesDir(): Promise<string> {
  if (!Bun.isStandaloneExecutable) {
    return import.meta.dir;
  }
  const files = Bun.embeddedFiles
    .filter(isNamedBlob)
    .filter(({ name }) => name.startsWith(`${EMBEDDED_ROOT}/`));
  const target = await installDir(files);
  if (!(await isReady(target))) {
    await extract(files, target);
  }
  return target;
}
