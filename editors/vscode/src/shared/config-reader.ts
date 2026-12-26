import path from "node:path";

import { type BoardId, isBoardId } from "#boards";

import type { ReadText } from "./types.ts";

/** In the order in which `panio` looks for them. */
const CONFIG_FILES = ["panio.config.ts", "panio.config.json"] as const;
const BOARD_DTS = ".panio/board.d.ts";

const STRING_OR_COMMENT =
  /(?<string>"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\/.*|\/\*[\s\S]*?\*\//gu;
const CONFIGURED_BOARD = /(?:^|[\s,{])["']?board["']?\s*:\s*["'`](?<board>[\w-]+)["'`]/u;
const GENERATED_BOARD = /readonly id: "(?<board>[\w-]+)"/u;

function matchBoard(text: string, pattern: RegExp): BoardId | undefined {
  const board = pattern.exec(text)?.groups?.["board"];
  return board !== undefined && isBoardId(board) ? board : undefined;
}

export function isConfigFile(file: string): boolean {
  return CONFIG_FILES.some((name) => name === path.basename(file));
}

export function findConfigFile(root: string, readText: ReadText): string | undefined {
  return CONFIG_FILES.map((name) => path.join(root, name)).find(
    (file) => readText(file) !== undefined,
  );
}

/** Reads the literal `board` of the config without running it. */
export function configuredBoard(root: string, readText: ReadText): BoardId | undefined {
  const file = findConfigFile(root, readText);
  const text = file === undefined ? undefined : readText(file);
  return text === undefined
    ? undefined
    : matchBoard(text.replaceAll(STRING_OR_COMMENT, "$<string>"), CONFIGURED_BOARD);
}

/** The board that the types of the project were generated for, which `--board` can change. */
export function activeBoard(root: string, readText: ReadText): BoardId | undefined {
  const generated = readText(path.join(root, BOARD_DTS)) ?? "";
  return matchBoard(generated, GENERATED_BOARD) ?? configuredBoard(root, readText);
}

export function isPanioProject(root: string, readText: ReadText): boolean {
  return (
    readText(path.join(root, BOARD_DTS)) !== undefined ||
    findConfigFile(root, readText) !== undefined
  );
}
