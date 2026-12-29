import { createHash } from "node:crypto";
import path from "node:path";

import { type BoardManifest, getBoard } from "#boards";
import {
  type CheckResult,
  type CompileResult,
  type ProjectOptions as CompilerOptions,
  type Diagnostic,
  checkWebTypes,
  generateBoardDts,
} from "#compiler";
import { publicDirectory } from "#web";

import { type DiscoveryOptions, discoverApi, filesUnder, webScripts } from "./api.ts";
import { ConfigError, loadConfig } from "./config.ts";
import type { EventSink, Project, ProjectOptions, ResolvedPanioConfig } from "./types.ts";

type VirtualFiles = CompilerOptions["virtualFiles"];

interface Sources {
  readonly root: string;
  readonly config: ResolvedPanioConfig | undefined;
  readonly virtualFiles?: VirtualFiles;
}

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

function overlay(virtualFiles: VirtualFiles): VirtualFiles {
  return (
    virtualFiles &&
    Object.fromEntries(
      Object.entries(virtualFiles).map(([name, text]) => [overlayName(name), text]),
    )
  );
}

type Compile = (options: CompilerOptions) => Promise<CompileResult>;

/** The program, and what is wrong with the files that it serves. */
interface Compiled {
  readonly result: CompileResult;
  readonly problems: readonly Diagnostic[];
}

async function compileDevice(
  project: Project,
  options: DiscoveryOptions,
  compile: Compile,
): Promise<Compiled> {
  const { root, config, board } = project;
  const heapBytes = config.memory?.heap;
  const { virtualFiles } = options;
  const { http, problems } = await discoverApi(project, options);
  const result = await compile({
    board,
    entry: config.entry,
    projectRoot: root,
    api: config.api,
    http,
    ...(virtualFiles && { virtualFiles }),
    ...(heapBytes !== undefined && { heapBytes }),
  });
  return { result, problems };
}

async function checkPages(
  project: Project,
  options: DiscoveryOptions,
): Promise<readonly Diagnostic[]> {
  const { virtualFiles } = options;
  return checkWebTypes({
    projectRoot: project.root,
    directory: project.config.web,
    scripts: await webScripts(project, options),
    ...(virtualFiles && { virtualFiles }),
  });
}

function isSame(a: Diagnostic, b: Diagnostic): boolean {
  return a.file === b.file && a.line === b.line && a.col === b.col && a.code === b.code;
}

/** What does not bundle has type errors as well, so those wait until it does. */
function pageProblems({ result, problems }: Compiled, types: readonly Diagnostic[]) {
  const isBundled = problems.every(({ code }) => code !== "WEB_BUNDLE");
  const known = result.diagnostics;
  const own = types.filter((error) => !known.some((other) => isSame(other, error)));
  return isBundled ? [...problems, ...own] : problems;
}

/**
 * Checks the program and its pages at the same time. Mistakes in the pages count like those in the
 * program, which has no output with either.
 */
export async function analyze(
  project: Project,
  given: DiscoveryOptions,
  compile: Compile,
): Promise<CompileResult> {
  const options = { ...given, virtualFiles: overlay(given.virtualFiles) };
  const [compiled, types] = await Promise.all([
    compileDevice(project, options, compile),
    checkPages(project, options),
  ]);
  const { result } = compiled;
  const problems = pageProblems(compiled, types);
  return problems.length === 0 ? result : { diagnostics: [...result.diagnostics, ...problems] };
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

/** Also looks behind configured directories that are links, which the glob of `src/` skips. */
async function sourceNames({ root, config, virtualFiles = {} }: Sources): Promise<string[]> {
  const scans = SOURCE_PATTERNS.map(async (pattern) =>
    Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: root, dot: true })),
  );
  const directories = config ? [config.api.path, config.web, publicDirectory(config.web)] : [];
  const configured = directories.map(async (directory) => {
    const names = await filesUnder(root, directory, "**/*", {});
    return names.map((name) => path.posix.join(directory, name));
  });
  const saved = await Promise.all([...scans, ...configured]);
  const unsaved = Object.keys(virtualFiles).filter((file) => file.startsWith("src/"));
  const names = saved.flat().map((name) => name.replaceAll(path.sep, "/"));
  return [...new Set([...names, ...unsaved])].toSorted((a, b) => a.localeCompare(b));
}

/**
 * Of the config and the sources. Packages that the pages use are not among them; their code is part
 * of what the compiler puts out.
 */
export async function fingerprint(sources: Sources): Promise<string> {
  const virtualFiles = overlay(sources.virtualFiles);
  const hash = createHash("sha256");
  for (const name of await sourceNames({ ...sources, virtualFiles })) {
    const text = virtualFiles?.[name];
    const content =
      text === undefined
        ? await Bun.file(path.join(sources.root, name)).bytes()
        : new TextEncoder().encode(text);
    hash.update(`${name}\0${content.byteLength}\0`).update(content);
  }
  return hash.digest("hex");
}

/** The dev loop fingerprints an invalid config before reporting it in the build cycle. */
export async function savedFingerprint(projectRoot: string): Promise<string> {
  try {
    return await fingerprint(await openProject({ projectRoot }));
  } catch (error) {
    if (error instanceof ConfigError) {
      return fingerprint({ root: path.resolve(projectRoot), config: undefined });
    }
    throw error;
  }
}
