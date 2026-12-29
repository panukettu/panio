import { stat } from "node:fs/promises";
import path from "node:path";

import { BOARD_IDS, type BoardId, isBoardId } from "#boards";
import { publicDirectory } from "#web";

import type { MemoryConfig, ResolvedApiConfig, ResolvedPanioConfig } from "./define-config.ts";
import type { ConfigErrorCode } from "./types.ts";

type Fields = Readonly<Record<string, unknown>>;

const CONFIG_FILES = ["panio.config.ts", "panio.config.json"] as const;
const DEFAULT_BAUD = 115_200;
const DEFAULT_API: ResolvedApiConfig = { path: "src/api", prefix: "/api" };
const DEFAULT_WEB = "src/web";
const URL_PREFIX = /^(?:\/[\w.~-]+)*$/u;
const DOT_SEGMENT = /\/\.{1,2}(?:\/|$)/u;

export const DEFAULT_ENTRY = "src/main.ts";

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;

  constructor(code: ConfigErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigError";
    this.code = code;
  }
}

export async function findConfig(projectRoot: string): Promise<string | undefined> {
  const files = CONFIG_FILES.map((name) => path.join(projectRoot, name));
  const present = await Promise.all(files.map(async (file) => Bun.file(file).exists()));
  return files.find((_, index) => present[index]);
}

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Bun ignores the query of `file:` URLs; only that of a plain path gets past its module cache. */
async function readConfig(file: string): Promise<unknown> {
  if (file.endsWith(".json")) {
    return Bun.file(file).json();
  }
  const { mtimeMs } = await stat(file);
  const module: unknown = await import(`${file}?t=${mtimeMs}`);
  return isFields(module) ? module["default"] : undefined;
}

function toBoardId(value: unknown, field: string): BoardId {
  if (typeof value !== "string" || !isBoardId(value)) {
    const known = BOARD_IDS.join(", ");
    throw new TypeError(`"${field}" is ${JSON.stringify(value)}, expected one of ${known}`);
  }
  return value;
}

function toTargets(value: unknown): readonly BoardId[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`"targets" must be an array of board ids`);
  }
  return value.map((target, index) => toBoardId(target, `targets[${index}]`));
}

function isSourcePath(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.startsWith("src/") &&
    !text.includes("\\") &&
    !DOT_SEGMENT.test(text)
  );
}

/** Everything that watches or typechecks a project looks for its sources in `src/`. */
function toEntry(value: unknown = DEFAULT_ENTRY): string {
  if (!isSourcePath(value) || !/[^/]\.ts$/u.test(value)) {
    throw new TypeError(`"entry" is ${JSON.stringify(value)}, expected a .ts file under src/`);
  }
  return path.posix.normalize(value);
}

function toPositive(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`"${field}" is ${JSON.stringify(value)}, expected a positive integer`);
  }
  return value;
}

function toSerial(value: unknown): ResolvedPanioConfig["serial"] {
  if (!isFields(value)) {
    throw new TypeError(`"serial" must be an object`);
  }
  return { baud: toPositive(value["baud"] ?? DEFAULT_BAUD, "serial.baud") };
}

function toMemory(value: unknown): MemoryConfig {
  if (!isFields(value)) {
    throw new TypeError(`"memory" must be an object`);
  }
  const { heap } = value;
  return heap === undefined ? {} : { heap: toPositive(heap, "memory.heap") };
}

function toSourceDirectory(value: unknown, field: string): string {
  const directory = isSourcePath(value) ? path.posix.join(value, ".") : "";
  if (!directory.startsWith("src/")) {
    throw new TypeError(`"${field}" is ${JSON.stringify(value)}, expected a directory under src/`);
  }
  return directory;
}

function toPrefix(value: unknown): string {
  if (typeof value !== "string" || !URL_PREFIX.test(value) || DOT_SEGMENT.test(value)) {
    const expected = `"" or a path like "/api" without a trailing slash`;
    throw new TypeError(`"api.prefix" is ${JSON.stringify(value)}, expected ${expected}`);
  }
  return value;
}

function toApi(value: unknown, web: string): ResolvedApiConfig {
  if (!isFields(value)) {
    throw new TypeError(`"api" must be an object`);
  }
  if (value["static"] !== undefined) {
    throw new TypeError(`"api.static" was removed, move its files to ${publicDirectory(web)}`);
  }
  const { path: routes = DEFAULT_API.path, prefix = DEFAULT_API.prefix } = value;
  return { path: toSourceDirectory(routes, "api.path"), prefix: toPrefix(prefix) };
}

/** Ignores case, like the file systems of macOS and Windows. */
function isWithin(directory: string, file: string): boolean {
  return `${file}/`.toLowerCase().startsWith(`${directory}/`.toLowerCase());
}

type SourcePaths = Pick<ResolvedPanioConfig, "entry" | "api" | "web">;

/** The device and the browser do not run the same sources. */
function requireApart({ entry, api, web }: SourcePaths): void {
  if (isWithin(web, api.path) || isWithin(api.path, web)) {
    throw new TypeError(`"api.path" and "web" overlap: ${api.path} and ${web}`);
  }
  if (isWithin(web, entry)) {
    throw new TypeError(`"entry" and "web" overlap: ${entry} and ${web}`);
  }
}

function toSourcePaths({ entry, api = {}, web = DEFAULT_WEB }: Fields): SourcePaths {
  const directory = toSourceDirectory(web, "web");
  const paths = { entry: toEntry(entry), api: toApi(api, directory), web: directory };
  requireApart(paths);
  return paths;
}

function resolveConfig(value: unknown): ResolvedPanioConfig {
  if (!isFields(value)) {
    throw new TypeError("expected a default export with a config object");
  }
  const board = toBoardId(value["board"], "board");
  const { memory } = value;
  return {
    board,
    ...toSourcePaths(value),
    serial: toSerial(value["serial"] ?? {}),
    ...(memory !== undefined && { memory: toMemory(memory) }),
    targets: [...new Set([board, ...toTargets(value["targets"] ?? [])])],
  };
}

/** Reads `panio.config.ts`, or `panio.config.json` without one. Rejects with `ConfigError`. */
export async function loadConfig(projectRoot: string): Promise<ResolvedPanioConfig> {
  const file = await findConfig(path.resolve(projectRoot));
  if (file === undefined) {
    const message = `no ${CONFIG_FILES.join(" or ")} in ${path.resolve(projectRoot)}`;
    throw new ConfigError("CONFIG_NOT_FOUND", message);
  }
  try {
    return resolveConfig(await readConfig(file));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError("CONFIG_INVALID", `${file}: ${reason}`, { cause: error });
  }
}
