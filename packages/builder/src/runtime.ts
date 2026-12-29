import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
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

function portableDirectories(features: BuildFeatures): string[] {
  return [
    ...(features.persist ? ["persist"] : []),
    ...(features.http ? ["http"] : []),
    ...(features.jpeg ? ["gfx"] : []),
    ...(features.stepper ? ["motion"] : []),
    ...(features.sd ? ["sd"] : []),
    ...(features.pulse ? ["pulse"] : []),
    ...(features.audio ? ["audio"] : []),
  ];
}

export function runtimeIncludes(
  runtimeDir: string,
  features: BuildFeatures = {},
): readonly string[] {
  const directories = ["include", "rt", ...portableDirectories(features)];
  return directories.map((directory) => `-I${path.join(runtimeDir, directory)}`);
}

async function filesIn(directory: string): Promise<string[]> {
  if (!existsSync(directory)) {
    return [];
  }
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

const HAL_MODULES: readonly (readonly [string, keyof BuildFeatures])[] = [
  ["_persist.c", "persist"],
  ["_wifi.c", "wifi"],
  ["_ble.c", "ble"],
  ["_stepper.c", "stepper"],
  ["_psram.c", "psram"],
  ["_camera.c", "camera"],
  ["_sd.c", "sd"],
  ["_pulse.c", "pulse"],
  ["_ble_central.c", "bleCentral"],
  ["_audio.c", "audio"],
];

function isEnabled(file: string, features: BuildFeatures): boolean {
  const module = HAL_MODULES.find(([suffix]) => file.endsWith(suffix));
  return module === undefined || features[module[1]] === true;
}

/** The host and MCU plans both collect portable modules here, including HTTP and WebSocket. */
export async function httpFiles(
  runtimeDir: string,
  features: BuildFeatures,
): Promise<readonly string[]> {
  const dirs = portableDirectories(features);
  const groups = await Promise.all(dirs.map(async (dir) => filesIn(path.join(runtimeDir, dir))));
  return groups.flat().filter((file) => features.ws || path.parse(file).name !== "panio_ws");
}

function netModules(family: HalFamily, { wifi, http, udp }: BuildFeatures): readonly string[] {
  if (family === "avr") {
    return [];
  }
  return [
    ...(family === "rp2" && wifi ? ["panio_dhcp"] : []),
    ...(http || udp ? ["panio_net_internal"] : []),
    ...(http ? ["panio_net_lwip"] : []),
    ...(udp ? ["panio_udp_lwip"] : []),
  ];
}

/** What HAL families with lwIP share. */
async function netFiles(
  runtimeDir: string,
  family: HalFamily,
  features: BuildFeatures,
): Promise<readonly string[]> {
  const modules = netModules(family, features);
  const files = await filesIn(path.join(runtimeDir, "net"));
  return files.filter((file) => modules.includes(path.parse(file).name));
}

/** The executor and one family's HAL with the requested features, which are archived together. */
export async function halFiles(
  runtimeDir: string,
  family: HalFamily,
  features: BuildFeatures = {},
): Promise<HalFiles> {
  const [executor, hal, portable, net] = await Promise.all([
    executorFiles(runtimeDir),
    filesIn(path.join(runtimeDir, `hal-${family}`)),
    httpFiles(runtimeDir, features),
    netFiles(runtimeDir, family, features),
  ]);
  const enabled = hal.filter((file) => isEnabled(file, features));
  const inputs = [...executor.inputs, ...enabled, ...portable, ...net];
  return { inputs, sources: inputs.filter((file) => file.endsWith(".c")) };
}
