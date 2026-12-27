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
import { isPanioModule } from "./scope.ts";
import type { Module, Project, ProjectOptions, Reporter, ScalarType, Session } from "./types.ts";

interface Loader {
  readonly program: Program;
  readonly reporter: Reporter;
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
  const file = await loader.program.getSourceFile(fileName);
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

function routeRoot({ projectRoot, api }: ProjectOptions): string {
  return path.resolve(projectRoot, api?.path ?? "src/api");
}

export function routePaths(options: ProjectOptions): readonly string[] {
  const root = routeRoot(options);
  return (options.http?.routeFiles ?? []).map((file) => path.resolve(root, file));
}

async function loadRoutes(loader: Loader, options: ProjectOptions): Promise<string[]> {
  const routes: string[] = [];
  for (const file of routePaths(options)) {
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
  const loader: Loader = { program, reporter, visited: new Set(), modules: new Map() };
  const requested = path.resolve(projectRoot, entry);
  const entryPath = (await loadModule(loader, requested)) ?? requested;
  const routes = await loadRoutes(loader, options);
  const structs = new Map();
  const facts = await collectFacts(checker, loader.modules.values(), structs, STRING);
  return {
    board,
    root: path.resolve(projectRoot),
    entry: entryPath,
    routeRoot: routeRoot(options),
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
