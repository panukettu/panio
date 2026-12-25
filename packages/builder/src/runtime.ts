import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";

import type { HalFamily } from "#boards";

import type { BuildFeatures, NamedBlob } from "./types.ts";

const BUNDLED_RUNTIME = path.join(import.meta.dir, "..", "..", "..", "runtime");
const EMBEDDED_ROOT = "runtime";
const READY_MARKER = ".ready";
const HASH_DIGITS = 12;

const extractedRuntimes = new Map<string, string>();

export interface HalFiles {
  readonly sources: readonly string[];
  /** Every file whose content decides the archive, headers included. */
  readonly inputs: readonly string[];
}

function isNamedBlob(blob: Blob): blob is NamedBlob {
  return "name" in blob && typeof blob.name === "string";
}

async function contentHash(files: readonly NamedBlob[]): Promise<string> {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(`\0${file.name}\0${file.size}\0`);
    hash.update(await file.bytes());
  }
  return hash.digest("hex").slice(0, HASH_DIGITS);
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

/** GCC cannot read the files embedded in a standalone executable, so they go to the cache. */
export async function resolveRuntimeDir(cacheDir: string): Promise<string> {
  if (!Bun.isStandaloneExecutable) {
    return BUNDLED_RUNTIME;
  }
  const known = extractedRuntimes.get(cacheDir);
  if (known !== undefined) {
    return known;
  }
  const files = Bun.embeddedFiles
    .filter(isNamedBlob)
    .filter(({ name }) => name.startsWith(`${EMBEDDED_ROOT}/`));
  const target = path.join(cacheDir, "runtime", await contentHash(files));
  if (!(await isReady(target))) {
    await extract(files, target);
  }
  extractedRuntimes.set(cacheDir, target);
  return target;
}

export function runtimeIncludes(runtimeDir: string): readonly string[] {
  return [`-I${path.join(runtimeDir, "include")}`, `-I${path.join(runtimeDir, "rt")}`];
}

async function filesIn(directory: string): Promise<string[]> {
  const files = await Array.fromAsync(new Bun.Glob("*.{c,h}").scan({ cwd: directory }));
  return files.toSorted((a, b) => a.localeCompare(b)).map((file) => path.join(directory, file));
}

export async function executorFiles(runtimeDir: string): Promise<HalFiles> {
  const groups = await Promise.all([
    filesIn(path.join(runtimeDir, "include")),
    filesIn(path.join(runtimeDir, "rt")),
  ]);
  const inputs = groups.flat();
  return { inputs, sources: inputs.filter((file) => file.endsWith(".c")) };
}

function isEnabled(file: string, { wifi = false, ble = false }: BuildFeatures): boolean {
  if (file.endsWith("_wifi.c")) {
    return wifi;
  }
  return ble || !file.endsWith("_ble.c");
}

/** The executor and one family's HAL with the requested radios, which are archived together. */
export async function halFiles(
  runtimeDir: string,
  family: HalFamily,
  features: BuildFeatures = {},
): Promise<HalFiles> {
  const [executor, hal] = await Promise.all([
    executorFiles(runtimeDir),
    filesIn(path.join(runtimeDir, `hal-${family}`)),
  ]);
  const inputs = [...executor.inputs, ...hal.filter((file) => isEnabled(file, features))];
  return { inputs, sources: inputs.filter((file) => file.endsWith(".c")) };
}
