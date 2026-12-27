import { stat } from "node:fs/promises";
import path from "node:path";

import { BOARD_IDS, type BoardId, isBoardId } from "#boards";

import type { MemoryConfig, ResolvedApiConfig, ResolvedPanioConfig } from "./define-config.ts";
import type { ConfigErrorCode } from "./types.ts";

type Fields = Readonly<Record<string, unknown>>;

const CONFIG_FILES = ["panio.config.ts", "panio.config.json"] as const;
const DEFAULT_BAUD = 115_200;
const DEFAULT_API: ResolvedApiConfig = { path: "src/api", static: "src/public", prefix: "/api" };
const URL_PREFIX = /^(?:\/[\w.~-]+)*$/u;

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

/** Everything that watches or typechecks a project looks for its sources in `src/`. */
function toEntry(value: unknown): string {
  const entry = typeof value === "string" ? path.posix.normalize(value) : "";
  if (!entry.startsWith("src/") || !entry.endsWith(".ts")) {
    throw new TypeError(`"entry" is ${JSON.stringify(value)}, expected a .ts file under src/`);
  }
  return entry;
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
  const text = typeof value === "string" ? value : "";
  // Unlike `normalize`, this also drops a trailing slash
  const directory = path.posix.join(text, ".");
  if (!directory.startsWith("src/") || text.split("/").includes("..")) {
    throw new TypeError(`"${field}" is ${JSON.stringify(value)}, expected a directory under src/`);
  }
  return directory;
}

function toPrefix(value: unknown): string {
  if (typeof value !== "string" || !URL_PREFIX.test(value)) {
    const expected = `"" or a path like "/api" without a trailing slash`;
    throw new TypeError(`"api.prefix" is ${JSON.stringify(value)}, expected ${expected}`);
  }
  return value;
}

function toApi(value: unknown): ResolvedApiConfig {
  if (!isFields(value)) {
    throw new TypeError(`"api" must be an object`);
  }
  const routes = toSourceDirectory(value["path"] ?? DEFAULT_API.path, "api.path");
  const files = toSourceDirectory(value["static"] ?? DEFAULT_API.static, "api.static");
  if (`${routes}/`.startsWith(`${files}/`) || `${files}/`.startsWith(`${routes}/`)) {
    throw new TypeError(`"api.path" and "api.static" overlap: ${routes} and ${files}`);
  }
  return { path: routes, static: files, prefix: toPrefix(value["prefix"] ?? DEFAULT_API.prefix) };
}

function resolveConfig(value: unknown): ResolvedPanioConfig {
  if (!isFields(value)) {
    throw new TypeError("expected a default export with a config object");
  }
  const board = toBoardId(value["board"], "board");
  const { memory } = value;
  return {
    board,
    entry: toEntry(value["entry"] ?? DEFAULT_ENTRY),
    serial: toSerial(value["serial"] ?? {}),
    ...(memory !== undefined && { memory: toMemory(memory) }),
    api: toApi(value["api"] ?? {}),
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
