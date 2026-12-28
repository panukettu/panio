import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ToolchainId } from "#boards";

import { run } from "./process.ts";
import { SDKS, TOOLCHAINS, downloadsFor } from "./registry.ts";
import type {
  BuildEventListener,
  Bytes,
  Download,
  InstallOptions,
  LocatedPackage,
  PackageId,
  PackageSpec,
  SearchPaths,
} from "./types.ts";

const PROGRESS_STEP_BYTES = 1_048_576;

function defaultCacheDir(): string {
  return process.env["PANIO_CACHE_DIR"] ?? path.join(homedir(), ".panio", "cache");
}

/** The cache, then `PATH`, then installations made by arduino-cli, Homebrew and Arm. */
export function defaultSearch(): SearchPaths {
  const home = homedir();
  const picoSdkPath = process.env["PICO_SDK_PATH"];
  return {
    cacheDir: defaultCacheDir(),
    path: process.env["PATH"] ?? "",
    fallbackRoots: [
      path.join(home, "Library", "Arduino15"),
      path.join(home, ".arduino15"),
      path.join(home, "AppData", "Local", "Arduino15"),
      "/opt/homebrew",
      "/usr/local",
      "/Applications",
    ],
    ...(picoSdkPath === undefined ? {} : { picoSdkPath }),
  };
}

export function packageSpec(id: PackageId): PackageSpec {
  return isToolchain(id) ? TOOLCHAINS[id] : SDKS[id];
}

function isToolchain(id: PackageId): id is ToolchainId {
  return Object.hasOwn(TOOLCHAINS, id);
}

/** Packages that one archive provides share its installation. */
const SHARED_INSTALLS: Partial<Record<PackageId, ToolchainId>> = {
  "avr-libc": "avr-gcc",
  "xtensa-esp32-elf-gcc": "xtensa-esp32s3-elf-gcc",
};

function installDir({ id, kind, version }: PackageSpec, cacheDir: string): string {
  return path.join(cacheDir, kind, `${SHARED_INSTALLS[id] ?? id}-${version}`);
}

async function isInstalled(root: string, spec: PackageSpec): Promise<boolean> {
  const found = await Promise.all(
    spec.markers.map(
      async (marker) =>
        (await Bun.file(path.join(root, marker)).exists()) ||
        Bun.file(path.join(root, `${marker}.exe`)).exists(),
    ),
  );
  return found.every(Boolean);
}

async function pathCandidates(spec: PackageSpec, search: SearchPaths): Promise<string[]> {
  if (spec.kind === "sdks") {
    return search.picoSdkPath !== undefined && spec.id === "pico-sdk" ? [search.picoSdkPath] : [];
  }
  const compiler = spec.id === "avr-libc" ? "avr-gcc" : spec.id;
  const found = Bun.which(compiler, { PATH: search.path });
  return found === null ? [] : [path.dirname(path.dirname(await realpath(found)))];
}

/** Matches one directory level per wildcard; a missing root has no candidates. */
async function expandFallback(root: string, pattern: string): Promise<string[]> {
  if (!(await isDirectory(root))) {
    return [];
  }
  const glob = new Bun.Glob(pattern);
  return Array.fromAsync(glob.scan({ cwd: root, onlyFiles: false, absolute: true }));
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isDirectory();
  } catch {
    return false;
  }
}

function newestFirst(paths: readonly string[]): string[] {
  return paths.toSorted((a, b) => b.localeCompare(a, "en", { numeric: true }));
}

async function fallbackCandidates(spec: PackageSpec, search: SearchPaths): Promise<string[]> {
  const lookups = search.fallbackRoots.flatMap((root) =>
    spec.fallbacks.map(async (pattern) => newestFirst(await expandFallback(root, pattern))),
  );
  const groups = await Promise.all(lookups);
  return groups.flat();
}

async function firstInstalled(
  candidates: readonly string[],
  spec: PackageSpec,
): Promise<string | undefined> {
  const complete = await Promise.all(candidates.map(async (root) => isInstalled(root, spec)));
  return candidates.find((_, index) => complete[index]);
}

export async function locatePackage(
  id: PackageId,
  search: SearchPaths,
): Promise<LocatedPackage | null> {
  const spec = packageSpec(id);
  const cached = installDir(spec, search.cacheDir);
  if (await isInstalled(cached, spec)) {
    return { root: cached, origin: "cache" };
  }
  const onPath = await firstInstalled(await pathCandidates(spec, search), spec);
  if (onPath !== undefined) {
    return { root: onPath, origin: "path" };
  }
  const fallback = await firstInstalled(await fallbackCandidates(spec, search), spec);
  return fallback === undefined ? null : { root: fallback, origin: "fallback" };
}

export class MissingPackageError extends Error {
  readonly id: PackageId;
  readonly downloadUrls: readonly string[];

  constructor(id: PackageId) {
    const spec = packageSpec(id);
    super(`${id} ${spec.version} is not installed`);
    this.name = "MissingPackageError";
    this.id = id;
    this.downloadUrls = downloadsFor(spec).map(({ url }) => url);
  }
}

export async function requirePackage(id: PackageId, search: SearchPaths): Promise<string> {
  const located = await locatePackage(id, search);
  if (located === null) {
    throw new MissingPackageError(id);
  }
  return located.root;
}

/* ---- Installation ---- */

interface InstallJob {
  readonly id: PackageId;
  readonly scratch: string;
  readonly onEvent: BuildEventListener | undefined;
}

/** Reports once per megabyte, and at the end when the server announced a length. */
function progressReporter({ id, onEvent }: InstallJob, totalBytes: number | null) {
  let receivedBytes = 0;
  let reportedBytes = 0;
  return (chunk: Bytes): void => {
    receivedBytes += chunk.byteLength;
    if (receivedBytes - reportedBytes < PROGRESS_STEP_BYTES && receivedBytes !== totalBytes) {
      return;
    }
    reportedBytes = receivedBytes;
    onEvent?.({ type: "download_progress", id, receivedBytes, totalBytes });
  };
}

/** Returns the SHA-256 of what was written. */
async function saveBody(
  body: ReadableStream<Bytes>,
  file: string,
  onChunk: (chunk: Bytes) => void,
): Promise<string> {
  const sink = Bun.file(file).writer();
  const hash = createHash("sha256");
  for await (const chunk of body) {
    hash.update(chunk);
    await sink.write(chunk);
    onChunk(chunk);
  }
  await sink.end();
  return hash.digest("hex");
}

async function fetchArchive(job: InstallJob, { url, sha256 }: Download): Promise<string> {
  job.onEvent?.({ type: "install_start", id: job.id, url });
  const { ok, status, body, headers } = await fetch(url);
  if (!ok || body === null) {
    throw new Error(`${url} answered ${status}`);
  }
  const file = path.join(job.scratch, path.basename(new URL(url).pathname));
  const report = progressReporter(job, Number(headers.get("content-length")) || null);
  const actual = await saveBody(body, file, report);
  if (actual !== sha256) {
    throw new Error(`${url} has checksum ${actual}, expected ${sha256}`);
  }
  return file;
}

async function unpack(job: InstallJob, download: Download, root: string): Promise<void> {
  const file = await fetchArchive(job, download);
  const into = path.join(root, download.into);
  await mkdir(into, { recursive: true });
  job.onEvent?.({ type: "extract_start", id: job.id });
  // GNU tar and bsdtar detect the compression; Windows ships bsdtar, which also reads zip
  await run(["tar", "-xf", file, "-C", into, "--strip-components", "1"]);
  await rm(file);
}

async function unpackAll(job: InstallJob, spec: PackageSpec, target: string): Promise<void> {
  const root = path.join(job.scratch, "root");
  for (const download of downloadsFor(spec)) {
    // Later archives unpack into directories of earlier ones
    await unpack(job, download, root);
  }
  if (!(await isInstalled(root, spec))) {
    throw new Error(`${spec.id} ${spec.version} is incomplete after unpacking`);
  }
  await mkdir(path.dirname(target), { recursive: true });
  await rm(target, { recursive: true, force: true });
  await rename(root, target);
}

async function installFresh(
  spec: PackageSpec,
  cacheDir: string,
  onEvent: BuildEventListener | undefined,
): Promise<LocatedPackage> {
  const { id } = spec;
  if (downloadsFor(spec).length === 0) {
    throw new Error(`${id} has no download for ${process.platform}-${process.arch}`);
  }
  await mkdir(cacheDir, { recursive: true });
  const scratch = await mkdtemp(path.join(cacheDir, "install-"));
  const root = installDir(spec, cacheDir);
  try {
    await unpackAll({ id, scratch, onEvent }, spec, root);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  onEvent?.({ type: "install_complete", id, root });
  return { root, origin: "cache" };
}

/** Downloads into the cache unless a usable installation already exists anywhere. */
export async function installPackage(
  id: PackageId,
  { search = defaultSearch(), onEvent }: InstallOptions = {},
): Promise<LocatedPackage> {
  const existing = await locatePackage(id, search);
  return existing ?? installFresh(packageSpec(id), search.cacheDir, onEvent);
}
