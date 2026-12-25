import { stat } from "node:fs/promises";
import path from "node:path";

import { BOARD_IDS, type BoardId, isBoardId } from "@panio/boards";

import type { ResolvedPanioConfig } from "./define-config.ts";
import type { ConfigErrorCode } from "./types.ts";

type Fields = Readonly<Record<string, unknown>>;

const CONFIG_FILES = ["panio.config.ts", "panio.config.json"] as const;
const DEFAULT_BAUD = 115_200;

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

function toBaud(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`"serial.baud" is ${JSON.stringify(value)}, expected a positive integer`);
  }
  return value;
}

function toSerial(value: unknown): ResolvedPanioConfig["serial"] {
  if (!isFields(value)) {
    throw new TypeError(`"serial" must be an object`);
  }
  return { baud: toBaud(value["baud"] ?? DEFAULT_BAUD) };
}

function resolveConfig(value: unknown): ResolvedPanioConfig {
  if (!isFields(value)) {
    throw new TypeError("expected a default export with a config object");
  }
  const board = toBoardId(value["board"], "board");
  return {
    board,
    entry: toEntry(value["entry"] ?? DEFAULT_ENTRY),
    serial: toSerial(value["serial"] ?? {}),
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
