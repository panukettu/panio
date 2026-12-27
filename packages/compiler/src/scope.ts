import {
  type BindingName,
  type ExportDeclaration,
  type Identifier,
  type ImportDeclaration,
  type ImportSpecifier,
  type Node,
  type Statement,
  SyntaxKind,
  isBindingElement,
  isBlock,
  isCaseOrDefaultClause,
  isExportDeclaration,
  isForInStatement,
  isForOfStatement,
  isForStatement,
  isFunctionDeclaration,
  isIdentifier,
  isImportDeclaration,
  isNamedExports,
  isNamedImports,
  isSourceFile,
  isStringLiteral,
  isVariableDeclarationList,
  isVariableStatement,
} from "typescript/ast";

import { isFunctionNode } from "./ast.ts";
import type {
  Binding,
  LexicalDeclaration,
  Module,
  Project,
  ValueDeclaration,
  FunctionNode,
} from "./types.ts";

type Names = Map<string, LexicalDeclaration>;

const PANIO_MODULE = /^@0xp\/panio(?:\/|$)/u;
const cache = new WeakMap<Node, Names>();

export function isPanioModule(specifier: string): boolean {
  return PANIO_MODULE.test(specifier);
}

function bind(names: Names, name: BindingName | undefined, owner: ValueDeclaration): void {
  if (name === undefined) {
    return;
  }
  if (isIdentifier(name)) {
    names.set(name.text, owner);
    return;
  }
  for (const element of name.elements) {
    if (isBindingElement(element)) {
      bind(names, element.name, element);
    }
  }
}

function bindImports(names: Names, { importClause }: ImportDeclaration): void {
  const bindings = importClause?.namedBindings;
  if (bindings !== undefined && isNamedImports(bindings)) {
    for (const element of bindings.elements) {
      names.set(element.name.text, element);
    }
  }
}

function bindVariables(names: Names, list: Node): void {
  if (isVariableDeclarationList(list)) {
    for (const declaration of list.declarations) {
      bind(names, declaration.name, declaration);
    }
  }
}

function bindStatement(names: Names, statement: Statement): void {
  if (isVariableStatement(statement)) {
    bindVariables(names, statement.declarationList);
  } else if (isFunctionDeclaration(statement)) {
    bind(names, statement.name, statement);
  } else if (isImportDeclaration(statement)) {
    bindImports(names, statement);
  }
}

function bindFunction(names: Names, node: FunctionNode): void {
  for (const parameter of node.parameters) {
    bind(names, parameter.name, parameter);
  }
}

function statementsOf(scope: Node): readonly Statement[] {
  const hasStatements = isSourceFile(scope) || isBlock(scope) || isCaseOrDefaultClause(scope);
  return hasStatements ? [...scope.statements] : [];
}

function loopInitializer(scope: Node): Node | undefined {
  const isLoop = isForStatement(scope) || isForOfStatement(scope) || isForInStatement(scope);
  return isLoop ? scope.initializer : undefined;
}

function collectNames(scope: Node): Names {
  const names: Names = new Map();
  if (isFunctionNode(scope)) {
    bindFunction(names, scope);
  }
  for (const statement of statementsOf(scope)) {
    bindStatement(names, statement);
  }
  const initializer = loopInitializer(scope);
  if (initializer !== undefined) {
    bindVariables(names, initializer);
  }
  return names;
}

function namesIn(scope: Node): Names {
  const names = cache.get(scope) ?? collectNames(scope);
  cache.set(scope, names);
  return names;
}

export function moduleOf(project: Project, node: Node): Module | undefined {
  return project.modules.get(node.getSourceFile().fileName);
}

function importedModule(module: Module, specifier: Node | undefined): Module["path"] | undefined {
  return specifier !== undefined && isStringLiteral(specifier)
    ? module.imports.get(specifier.text)
    : undefined;
}

function resolveSpecifier(
  project: Project,
  module: Module,
  specifier: Node | undefined,
  name: string,
  visited: Set<string>,
): Binding | undefined {
  if (specifier !== undefined && isStringLiteral(specifier) && isPanioModule(specifier.text)) {
    return { kind: "panio", module: specifier.text, name };
  }
  const target = project.modules.get(importedModule(module, specifier) ?? "");
  return target && findExport(project, target, name, visited);
}

function resolveDeclaration(
  project: Project,
  module: Module,
  node: LexicalDeclaration | undefined,
  visited = new Set<string>(),
): Binding | undefined {
  if (node?.kind !== SyntaxKind.ImportSpecifier) {
    return node && { kind: "declaration", node };
  }
  return resolveImport(project, module, node, visited);
}

function resolveImport(
  project: Project,
  module: Module,
  node: ImportSpecifier,
  visited: Set<string>,
): Binding | undefined {
  let declaration: Node = node;
  while (!isImportDeclaration(declaration)) {
    declaration = declaration.parent;
  }
  const { text } = node.propertyName ?? node.name;
  return resolveSpecifier(project, module, declaration.moduleSpecifier, text, visited);
}

function* orderedExports({ file }: Module): Iterable<ExportDeclaration> {
  const wildcards: ExportDeclaration[] = [];
  for (const statement of file.statements.filter(isExportDeclaration)) {
    if (statement.exportClause === undefined) {
      wildcards.push(statement);
    } else {
      yield statement;
    }
  }
  yield* wildcards;
}

function findReExport(
  project: Project,
  module: Module,
  statement: ExportDeclaration,
  name: string,
  visited: Set<string>,
): Binding | undefined {
  if (statement.isTypeOnly) {
    return undefined;
  }
  const { exportClause, moduleSpecifier } = statement;
  if (exportClause === undefined) {
    return resolveSpecifier(project, module, moduleSpecifier, name, visited);
  }
  const element = isNamedExports(exportClause)
    ? exportClause.elements.find(
        (candidate) => !candidate.isTypeOnly && candidate.name.text === name,
      )
    : undefined;
  if (element === undefined) {
    return undefined;
  }
  const { text } = element.propertyName ?? element.name;
  return moduleSpecifier === undefined
    ? resolveDeclaration(project, module, namesIn(module.file).get(text), visited)
    : resolveSpecifier(project, module, moduleSpecifier, text, visited);
}

function isExported(node: LexicalDeclaration): boolean {
  let current: Node = node;
  while (!isSourceFile(current.parent)) {
    current = current.parent;
  }
  return current.getModifiers()?.some(({ kind }) => kind === SyntaxKind.ExportKeyword) ?? false;
}

/** Modules may re-export each other, so `visited` holds the exports that are being looked for. */
export function findExport(
  project: Project,
  module: Module,
  name: string,
  visited = new Set<string>(),
): Binding | undefined {
  const key = `${module.path}\0${name}`;
  if (visited.has(key)) {
    return undefined;
  }
  visited.add(key);
  const local = namesIn(module.file).get(name);
  if (local !== undefined && isExported(local)) {
    return resolveDeclaration(project, module, local, visited);
  }
  for (const statement of orderedExports(module)) {
    const found = findReExport(project, module, statement, name, visited);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/** `undefined` for globals such as `Math`. */
export function resolveBinding(project: Project, id: Identifier): Binding | undefined {
  const module = moduleOf(project, id);
  if (module === undefined) {
    return undefined;
  }
  let scope: Node = id;
  while (!isSourceFile(scope)) {
    scope = scope.parent;
    const found = namesIn(scope).get(id.text);
    if (found !== undefined) {
      return resolveDeclaration(project, module, found);
    }
  }
  return undefined;
}
