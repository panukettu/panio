import { createHash } from "node:crypto";
import path from "node:path";

import { type BoardManifest, getBoard } from "#boards";
import {
  type CheckResult,
  type ProjectOptions as CompilerOptions,
  generateBoardDts,
} from "#compiler";

import { type DiscoveryOptions, discoverApi } from "./api.ts";
import { ConfigError, loadConfig } from "./config.ts";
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

function overlayName(name: string): string {
  // Editors may send a Windows source path even when checking on POSIX.
  const windows = name.startsWith("src\\") && !name.includes("/");
  const separator = windows ? path.win32.sep : path.sep;
  return path.posix.normalize(name.replaceAll(separator, "/"));
}

export async function compilerOptions(
  project: Project,
  options: DiscoveryOptions,
): Promise<CompilerOptions> {
  const { root, config, board } = project;
  const heapBytes = config.memory?.heap;
  const virtualFiles =
    options.virtualFiles &&
    Object.fromEntries(
      Object.entries(options.virtualFiles).map(([name, text]) => [overlayName(name), text]),
    );
  return {
    board,
    entry: config.entry,
    projectRoot: root,
    api: config.api,
    http: await discoverApi(project, { ...options, virtualFiles }),
    ...(virtualFiles && { virtualFiles }),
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

async function diskOptions(projectRoot: string): Promise<CompilerOptions | undefined> {
  try {
    return await compilerOptions(await openProject({ projectRoot }), {});
  } catch (error) {
    // The dev loop fingerprints an invalid config before reporting it in the build cycle.
    if (error instanceof ConfigError) {
      return undefined;
    }
    throw error;
  }
}

function apiFiles({ api, http }: CompilerOptions): string[] {
  if (!api || !http) {
    return [];
  }
  return [
    ...http.routeFiles.map((name) => path.posix.join(api.path, name)),
    ...http.assets.map(({ file }) => file),
  ];
}

async function sourceNames(
  projectRoot: string,
  input: CompilerOptions | undefined,
): Promise<string[]> {
  const scans = SOURCE_PATTERNS.map(async (pattern) =>
    Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: projectRoot, dot: true })),
  );
  const groups = await Promise.all(scans);
  const saved = groups.flat().map((name) => name.replaceAll(path.sep, "/"));
  const overlays = Object.keys(input?.virtualFiles ?? {}).filter((file) => file.startsWith("src/"));
  const files = input ? apiFiles(input) : [];
  return [...new Set([...saved, ...overlays, ...files])].toSorted((a, b) => a.localeCompare(b));
}

/** Include API inputs even when a configured directory is a link that the src glob skips. */
export async function fingerprint(projectRoot: string, options?: CompilerOptions): Promise<string> {
  const input = options ?? (await diskOptions(projectRoot));
  const names = await sourceNames(projectRoot, input);
  const hash = createHash("sha256");
  for (const name of names) {
    const text = input?.virtualFiles?.[name];
    const content =
      text === undefined
        ? await Bun.file(path.join(projectRoot, name)).bytes()
        : new TextEncoder().encode(text);
    hash.update(`${name}\0${content.byteLength}\0`).update(content);
  }
  return hash.digest("hex");
}
