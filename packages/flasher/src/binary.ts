import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { FlasherResult, NamedBlob } from "./types.ts";

const BINARY_NAME = "panio-flasher";
const BINARY_FILE = process.platform === "win32" ? `${BINARY_NAME}.exe` : BINARY_NAME;
const REPO_BINARY = path.join(
  import.meta.dir,
  "../../../native/flasher/target/release",
  BINARY_FILE,
);

const PLATFORM_PACKAGE = `@0xp/panio-flasher-${process.platform}-${process.arch}`;

/** Where Bun mounts the files of `Bun.embeddedFiles`. */
const EMBEDDED_ROOT = process.platform === "win32" ? String.raw`B:\~BUN\root` : "/$bunfs/root";

/** The cache root is the one of `#builder`. */
function cachedBinary(): string {
  const cacheDir = process.env["PANIO_CACHE_DIR"] ?? path.join(homedir(), ".panio", "cache");
  return path.join(cacheDir, "bin", BINARY_FILE);
}

function isNamedBlob(blob: Blob): blob is NamedBlob {
  return "name" in blob && typeof blob.name === "string";
}

/** Goes through `node:fs`, because blobs cannot be read synchronously. */
function readEmbedded(): Buffer | undefined {
  const embedded = Bun.embeddedFiles
    .filter(isNamedBlob)
    .find(({ name }) => name === BINARY_FILE || name.endsWith(`/${BINARY_FILE}`));
  return embedded && readFileSync(path.join(EMBEDDED_ROOT, embedded.name));
}

/** Renaming a new file into place leaves a flasher that is still running intact. */
function install(binary: Buffer, target: string): void {
  const staged = `${target}.${process.pid}`;
  mkdirSync(path.dirname(target), { recursive: true });
  try {
    writeFileSync(staged, binary);
    chmodSync(staged, 0o755);
    renameSync(staged, target);
  } finally {
    rmSync(staged, { force: true });
  }
}

function extractEmbedded(): string | undefined {
  const binary = readEmbedded();
  if (binary === undefined) {
    return undefined;
  }
  const target = cachedBinary();
  if (!existsSync(target) || !readFileSync(target).equals(binary)) {
    install(binary, target);
  }
  return target;
}

/** npm installs only the optional dependency that matches the platform. */
function installedBinary(): readonly string[] {
  try {
    const manifest = Bun.resolveSync(`${PLATFORM_PACKAGE}/package.json`, import.meta.dir);
    return [path.join(path.dirname(manifest), "bin", BINARY_FILE)];
  } catch {
    return [];
  }
}

function discoveryCandidates(): readonly string[] {
  if (!Bun.isStandaloneExecutable) {
    return [REPO_BINARY, ...installedBinary(), cachedBinary(), BINARY_NAME];
  }
  const embedded = extractEmbedded();
  const sibling = path.join(path.dirname(process.execPath), BINARY_FILE);
  return embedded === undefined ? [sibling, cachedBinary(), BINARY_NAME] : [embedded];
}

/** An explicit path (`override`, then `PANIO_FLASHER_BIN`) never falls back to discovery. */
export function resolveFlasherBinary(override?: string): FlasherResult<string> {
  const { PANIO_FLASHER_BIN } = process.env;
  const explicit = override ?? PANIO_FLASHER_BIN;
  const candidates = explicit === undefined ? discoveryCandidates() : [explicit];
  const found = candidates.map((file) => Bun.which(file)).find((file) => file !== null);
  if (found === undefined) {
    const message = `no executable flasher at ${candidates.join(", ")}`;
    return { ok: false, code: "BINARY_NOT_FOUND", message };
  }
  return { ok: true, value: found };
}
