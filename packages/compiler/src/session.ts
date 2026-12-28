import { existsSync } from "node:fs";
import path from "node:path";

import {
  API,
  ModuleDetectionKind,
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
} from "typescript/async";
import { createFileSystemLayer } from "typescript/fs";

import { generateBoardDts } from "./board-dts.ts";
import { modulePath, routePaths } from "./project.ts";
import { resolveTsserverPath } from "./tsgo.ts";
import type { ProjectOptions, Session } from "./types.ts";

/** Mirrors `@0xp/panio/tsconfig.base.json`, so the editor and `panio check` agree. */
const COMPILER_OPTIONS = {
  lib: ["lib.esnext.d.ts"],
  target: ScriptTarget.ESNext,
  module: ModuleKind.Preserve,
  moduleDetection: ModuleDetectionKind.Force,
  moduleResolution: ModuleResolutionKind.Bundler,
  customConditions: ["panio-user"],
  types: [],
  allowImportingTsExtensions: true,
  verbatimModuleSyntax: true,
  noEmit: true,
  strict: true,
  skipLibCheck: true,
  noFallthroughCasesInSwitch: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
};

function hasLiteralBackslash(file: string): boolean {
  return path.sep === "/" && file.includes("\\");
}

function virtualSources(
  { projectRoot, virtualFiles = {} }: ProjectOptions,
  routes: ReadonlyMap<string, string>,
) {
  const files = new Map<string, string>();
  const links = new Map<string, string>();
  for (const [name, text] of Object.entries(virtualFiles)) {
    const file = path.resolve(projectRoot, name);
    const target = routes.get(file) ?? modulePath(file);
    if (!hasLiteralBackslash(target)) {
      files.set(target, text);
    }
    if (file !== target && !hasLiteralBackslash(file)) {
      links.set(file, target);
    }
  }
  return { files, links };
}

async function fileLayer(
  options: ProjectOptions,
  boardDts: string,
  routes: ReadonlyMap<string, string>,
) {
  const { files, links } = virtualSources(options, routes);
  for (const [file, target] of routes) {
    if (hasLiteralBackslash(file) && !files.has(target)) {
      files.set(target, await Bun.file(file).text());
    }
  }
  files.set(boardDts, generateBoardDts(options.board));
  const symlinks = Object.fromEntries([...links].map(([file, target]) => [file, { target }]));
  return createFileSystemLayer([...files], { symlinks });
}

async function analyzeSnapshot<T>(
  api: API,
  options: ProjectOptions,
  use: (session: Session) => Promise<T>,
): Promise<T> {
  const entry = modulePath(path.resolve(options.projectRoot, options.entry));
  const boardDts = path.resolve(options.projectRoot, ".panio/board.d.ts");
  const routes = routePaths(options);
  const rootFiles = [entry, ...routes.values(), boardDts];
  const fileSystem = await fileLayer(options, boardDts, routes);
  const snapshot = await api.createSnapshot({
    fileSystem,
    createPrograms: [{ rootFiles, compilerOptions: COMPILER_OPTIONS }],
  });
  try {
    const [program] = snapshot.operation.createdPrograms;
    return await use({ program, checker: program.getProject().checker });
  } finally {
    await snapshot.dispose();
  }
}

function flipCase(text: string): string {
  return text.replaceAll(/[a-z]/giu, (letter) =>
    letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase(),
  );
}

/** TypeScript would probe its own module path, which a standalone executable has only inside it. */
function hasCaseSensitiveFiles(directory: string): boolean {
  const flipped = flipCase(directory);
  return flipped === directory || !existsSync(directory)
    ? process.platform !== "darwin" && process.platform !== "win32"
    : !existsSync(flipped);
}

/** Runs `use` against a typechecked program; the compiler process ends with the call. */
export async function withSession<T>(
  options: ProjectOptions,
  use: (session: Session) => Promise<T>,
): Promise<T> {
  const api = new API({
    tsserverPath: await resolveTsserverPath(),
    useCaseSensitiveFileNames: hasCaseSensitiveFiles(options.projectRoot),
  });
  try {
    return await analyzeSnapshot(api, options, use);
  } finally {
    await api.close();
  }
}
