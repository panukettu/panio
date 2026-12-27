import { createHash } from "node:crypto";
import path from "node:path";

import { type BoardManifest, getBoard } from "#boards";
import {
  type CheckResult,
  type ProjectOptions as CompilerOptions,
  generateBoardDts,
} from "#compiler";

import { type DiscoveryOptions, discoverApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import type { EventSink, Project, ProjectOptions } from "./types.ts";

const SOURCE_PATTERNS = ["panio.config.{ts,json}", "src/**/*"];

export async function openProject({ projectRoot, board }: ProjectOptions): Promise<Project> {
  const root = path.resolve(projectRoot);
  const config = await loadConfig(root);
  return { root, config, board: getBoard(board ?? config.board) };
}

async function hasContent(file: string, content: string): Promise<boolean> {
  const current = Bun.file(file);
  return (await current.exists()) && (await current.text()) === content;
}

/** Leaves an up-to-date file alone, since editors reload the project after every write. */
export async function writeBoardDts(
  root: string,
  board: BoardManifest,
  onEvent: EventSink,
): Promise<void> {
  const file = path.join(root, ".panio", "board.d.ts");
  const content = generateBoardDts(board);
  if (!(await hasContent(file, content))) {
    await Bun.write(file, content);
    onEvent({ type: "board_dts_written", path: file, board: board.id });
  }
}

export async function compilerOptions(
  project: Project,
  options: DiscoveryOptions,
): Promise<CompilerOptions> {
  const { root, config, board } = project;
  const heapBytes = config.memory?.heap;
  return {
    board,
    entry: config.entry,
    projectRoot: root,
    api: config.api,
    http: await discoverApi(project, options),
    ...(options.virtualFiles && { virtualFiles: options.virtualFiles }),
    ...(heapBytes !== undefined && { heapBytes }),
  };
}

export function emitAnalysis(
  { board }: Project,
  { diagnostics, memory }: CheckResult,
  onEvent: EventSink,
): void {
  onEvent({ type: "diagnostics", diagnostics });
  if (memory !== undefined) {
    onEvent({ type: "memory_report", board: board.id, report: memory });
  }
}

/** Hash of the config and everything in `src/`. */
export async function fingerprint(projectRoot: string): Promise<string> {
  const scans = SOURCE_PATTERNS.map(async (pattern) =>
    Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: projectRoot, dot: true })),
  );
  const groups = await Promise.all(scans);
  const names = groups.flat().toSorted((a, b) => a.localeCompare(b));
  const hash = createHash("sha256");
  for (const name of names) {
    const content = await Bun.file(path.join(projectRoot, name)).bytes();
    hash.update(`${name}\0${content.byteLength}\0`).update(content);
  }
  return hash.digest("hex");
}
