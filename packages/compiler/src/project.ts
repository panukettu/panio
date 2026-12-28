import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import {
  type Node,
  type SourceFile,
  type Statement,
  type StringLiteral,
  SyntaxKind,
  isExportDeclaration,
  isImportDeclaration,
  isStringLiteral,
} from "typescript/ast";
import type { Program } from "typescript/async";

import { STRING } from "./ctypes.ts";
import { collectFacts } from "./facts.ts";
import { collectWildcardNames, isPanioModule } from "./scope.ts";
import type { Module, Project, ProjectOptions, Reporter, ScalarType, Session } from "./types.ts";

interface Loader {
  readonly program: Program;
  readonly reporter: Reporter;
  readonly routes: ReadonlyMap<string, string>;
  readonly visited: Set<string>;
  /** In evaluation order. */
  readonly modules: Map<string, Module>;
}

/** Types are resolved by the checker, so type-only imports load no module. */
function linkedModule(statement: Statement): Node | undefined {
  if (isImportDeclaration(statement)) {
    const isTypeOnly = statement.importClause?.phaseModifier === SyntaxKind.TypeKeyword;
    return isTypeOnly ? undefined : statement.moduleSpecifier;
  }
  return isExportDeclaration(statement) && !statement.isTypeOnly
    ? statement.moduleSpecifier
    : undefined;
}

function specifiersOf(file: SourceFile): readonly StringLiteral[] {
  return file.statements.flatMap((statement) => {
    const specifier = linkedModule(statement);
    return specifier !== undefined && isStringLiteral(specifier) ? [specifier] : [];
  });
}

/** Only the project's own modules are compiled; packages other than `@0xp/panio/*` have no C code. */
async function resolveImport(
  loader: Loader,
  specifier: StringLiteral,
): Promise<string | undefined> {
  const { program, reporter } = loader;
  if (!specifier.text.startsWith(".")) {
    const message = `\`${specifier.text}\` cannot be compiled; import from @0xp/panio/* or project files`;
    reporter.error(specifier, "MODULE_NOT_FOUND", message);
    return undefined;
  }
  const resolved = await program.getResolvedModuleFromModuleSpecifier(specifier);
  return resolved === undefined ? undefined : loadModule(loader, resolved.resolvedFileName);
}

async function loadModule(loader: Loader, fileName: string): Promise<string | undefined> {
  const target = loader.routes.get(path.resolve(fileName)) ?? fileName;
  const file = await loader.program.getSourceFile(target);
  if (file === undefined || loader.visited.has(file.fileName)) {
    return file?.fileName;
  }
  loader.visited.add(file.fileName);
  const imports = new Map<string, string>();
  for (const specifier of specifiersOf(file).filter(({ text }) => !isPanioModule(text))) {
    const target = await resolveImport(loader, specifier);
    if (target !== undefined) {
      imports.set(specifier.text, target);
    }
  }
  loader.modules.set(file.fileName, { path: file.fileName, file, imports });
  return file.fileName;
}

/** The real path, as far as it exists: unsaved files are only in memory. */
export function canonical(file: string): string {
  if (existsSync(file)) {
    return realpathSync(file);
  }
  const parent = path.dirname(file);
  return parent === file ? file : path.join(canonical(parent), path.basename(file));
}

/** Where relative imports find a module: in the real directory, under the name of a linked file. */
export function modulePath(file: string): string {
  return path.join(canonical(path.dirname(file)), path.basename(file));
}

function routeRoot({ projectRoot, api }: ProjectOptions): string {
  return path.resolve(projectRoot, api?.path ?? "src/api");
}

/** Both tsgo and the route parser interpret backslashes as separators. */
export function backslashEscape(files: readonly string[]): string {
  let escape = "%5C";
  while (files.some((file) => file.toUpperCase().includes(escape))) {
    escape = `%25${escape.slice(1)}`;
  }
  return escape;
}

/** Requested filenames mapped to their unique TypeScript module paths. */
export function routePaths(options: ProjectOptions): ReadonlyMap<string, string> {
  const directory = routeRoot(options);
  const root = canonical(directory);
  const files = options.http?.routeFiles ?? [];
  const escape = backslashEscape(files);
  const paths = new Map<string, string>();
  for (const file of files) {
    const source = canonical(path.resolve(root, file));
    const relative = path.relative(root, source);
    if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      const name = path.sep === "/" ? relative.replaceAll("\\", escape) : relative;
      paths.set(path.resolve(directory, file), path.join(root, name));
    }
  }
  return paths;
}

async function loadRoutes(loader: Loader): Promise<string[]> {
  const routes: string[] = [];
  for (const file of loader.routes.values()) {
    const canonical = await loadModule(loader, file);
    if (canonical !== undefined) {
      routes.push(canonical);
    }
  }
  return routes;
}

/** Loads the entry and route roots in one module graph. */
export async function loadProject(
  { program, checker }: Session,
  options: ProjectOptions,
  reporter: Reporter,
): Promise<Project> {
  const { board, entry, projectRoot, http } = options;
  const loader: Loader = {
    program,
    reporter,
    routes: routePaths(options),
    visited: new Set(),
    modules: new Map(),
  };
  const requested = modulePath(path.resolve(projectRoot, entry));
  const entryPath = (await loadModule(loader, requested)) ?? requested;
  const routes = await loadRoutes(loader);
  for (const { file } of loader.modules.values()) {
    await collectWildcardNames(checker, file);
  }
  const structs = new Map();
  const facts = await collectFacts(checker, loader.modules.values(), structs, STRING);
  return {
    board,
    root: path.resolve(projectRoot),
    entry: entryPath,
    routeRoot: canonical(routeRoot(options)),
    routes,
    http,
    modules: loader.modules,
    facts,
    structs,
  };
}

/** The same project, whose strings have the type `text`. */
export async function withTexts(
  { checker }: Session,
  project: Project,
  text: ScalarType,
): Promise<Project> {
  const structs = new Map();
  const facts = await collectFacts(checker, project.modules.values(), structs, text);
  return { ...project, facts, structs };
}
