import path from "node:path";

import { type BoardId, isBoardId } from "#boards";

import type { ReadText } from "./types.ts";

/** In the order in which `panio` looks for them. */
const CONFIG_FILES = ["panio.config.ts", "panio.config.json"] as const;
const BOARD_DTS = ".panio/board.d.ts";
const DEFAULT_WEB = "src/web";

const STRING_OR_COMMENT =
  /(?<string>"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\/.*|\/\*[\s\S]*?\*\//gu;
const CONFIGURED_BOARD = /(?:^|[\s,{])["']?board["']?\s*:\s*["'`](?<board>[\w-]+)["'`]/u;
const CONFIGURED_WEB = /(?:^|[\s,{])["']?web["']?\s*:\s*["'`](?<web>src\/[^"'`]+)["'`]/u;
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

/** The config without its comments; empty if there is none. */
function configText(root: string, readText: ReadText): string {
  const file = findConfigFile(root, readText);
  const text = file === undefined ? undefined : readText(file);
  return text?.replaceAll(STRING_OR_COMMENT, "$<string>") ?? "";
}

/** Reads the literal `board` of the config without running it. */
export function configuredBoard(root: string, readText: ReadText): BoardId | undefined {
  return matchBoard(configText(root, readText), CONFIGURED_BOARD);
}

/** Whether `file` is in the folder for the browser, whose code is not firmware. */
export function isWebFile(root: string, file: string, readText: ReadText): boolean {
  const web = CONFIGURED_WEB.exec(configText(root, readText))?.groups?.["web"] ?? DEFAULT_WEB;
  return file.startsWith(path.resolve(root, web) + path.sep);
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
