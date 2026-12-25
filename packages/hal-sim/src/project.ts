import { existsSync } from "node:fs";
import path from "node:path";

import { BOARD_IDS, type BoardId, isBoardId } from "@panio/boards";

import type { SimProject, SimProjectOptions } from "./types.ts";
import { type Fields, errorMessage, isFields } from "./worker-protocol.ts";

const CONFIG_FILES = ["panio.config.ts", "panio.config.json"] as const;
const DEFAULT_ENTRY = "src/main.ts";

async function findConfig(projectRoot: string): Promise<string | undefined> {
  const files = CONFIG_FILES.map((name) => path.join(projectRoot, name));
  const present = await Promise.all(files.map(async (file) => Bun.file(file).exists()));
  return files.find((_, index) => present[index]);
}

async function importConfig(file: string): Promise<unknown> {
  if (file.endsWith(".json")) {
    return Bun.file(file).json();
  }
  const module: unknown = await import(file);
  return isFields(module) ? module["default"] : undefined;
}

async function readConfig(file: string): Promise<Fields> {
  try {
    const config = await importConfig(file);
    if (!isFields(config)) {
      throw new TypeError("expected a default export with a config object");
    }
    return config;
  } catch (error) {
    throw new Error(`${file}: ${errorMessage(error)}`, { cause: error });
  }
}

function toBoardId(value: unknown): BoardId {
  if (typeof value !== "string" || !isBoardId(value)) {
    const known = BOARD_IDS.join(", ");
    throw new TypeError(`"board" is ${JSON.stringify(value)}, expected one of ${known}`);
  }
  return value;
}

function toEntry(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError(`"entry" is ${JSON.stringify(value)}, expected a path`);
  }
  return value;
}

/**
 * Options win over the config, which may be missing if they name the board. Imports the config, so
 * it needs `@panio/core` and must run in the worker, whose modules are dropped on a reload.
 */
export async function resolveProject(
  projectRoot: string,
  { board, entry }: Pick<SimProjectOptions, "board" | "entry">,
): Promise<SimProject> {
  if (!existsSync(projectRoot)) {
    throw new Error(`${projectRoot} does not exist`);
  }
  const file = await findConfig(projectRoot);
  if (file === undefined && board === undefined) {
    throw new Error(`no ${CONFIG_FILES.join(" or ")} in ${projectRoot}`);
  }
  const config = file === undefined ? {} : await readConfig(file);
  return {
    boardId: board ?? toBoardId(config["board"]),
    entry: path.resolve(projectRoot, entry ?? toEntry(config["entry"] ?? DEFAULT_ENTRY)),
  };
}
