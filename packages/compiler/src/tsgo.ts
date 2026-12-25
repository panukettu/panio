import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import tsPkg from "typescript/package.json" with { type: "json" };

import type { NamedBlob } from "./types.ts";

const EMBEDDED_ROOT = "lib";
const EXE_NAME = process.platform === "win32" ? "tsc.exe" : "tsc";
const READY_MARKER = ".ready";

function isNamedBlob(blob: Blob): blob is NamedBlob {
  return "name" in blob && typeof blob.name === "string";
}

/** The size stands in for a hash, which would take longer than the rest of a warm start. */
function installDir({ size }: NamedBlob): string {
  const cacheDir = process.env["PANIO_CACHE_DIR"] ?? path.join(homedir(), ".panio", "cache");
  const id = `${tsPkg.version}-${process.platform}-${process.arch}-${size}`;
  return path.join(cacheDir, "tsgo", id);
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
    await chmod(path.join(root, EXE_NAME), 0o755);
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

/** The compiler reads `lib.*.d.ts` from its own directory, so all of `lib/` goes to the cache. */
async function extractEmbedded(): Promise<string | undefined> {
  const files = Bun.embeddedFiles
    .filter(isNamedBlob)
    .filter(({ name }) => name.startsWith(`${EMBEDDED_ROOT}/`));
  const exe = files.find(({ name }) => name === `${EMBEDDED_ROOT}/${EXE_NAME}`);
  if (exe === undefined) {
    return undefined;
  }
  const target = installDir(exe);
  if (!(await isReady(target))) {
    await extract(files, target);
  }
  return path.join(target, EXE_NAME);
}

/** Undefined leaves the lookup in `node_modules` to `typescript`. */
export async function resolveTsserverPath(): Promise<string | undefined> {
  const explicit = process.env["PANIO_TSGO_BIN"];
  if (explicit !== undefined && explicit !== "") {
    return explicit;
  }
  return Bun.isStandaloneExecutable ? extractEmbedded() : undefined;
}
