import ts from "ts5";

import type { FileAliases } from "./types.ts";

const BOARD_MODULE = "@0xp/panio/board";
const HAL_MODULES = new Set(["@0xp/panio/hal", "@0xp/panio/std"]);

interface MutableAliases {
  readonly boardNames: Set<string>;
  readonly pinsNames: Set<string>;
  readonly busNames: Map<string, string>;
  readonly halImports: Map<string, string>;
}

function isHalModule(specifier: string): boolean {
  return HAL_MODULES.has(specifier) || specifier.startsWith("@0xp/panio/std/");
}

export function parseFile(fileName: string, text: string): ts.SourceFile {
  const kind = fileName.endsWith(".json") ? ts.ScriptKind.JSON : ts.ScriptKind.TS;
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
}

/** The deepest node that contains or touches `position`. */
export function nodeAt(file: ts.SourceFile, position: number): ts.Node {
  let node: ts.Node = file;
  let next: ts.Node | undefined = file;
  while (next !== undefined) {
    node = next;
    next = ts.forEachChild(node, (child) =>
      child.pos <= position && position <= child.end ? child : undefined,
    );
  }
  return node;
}

export function descendants(root: ts.Node): readonly ts.Node[] {
  const found: ts.Node[] = [];
  const pending = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    found.push(node);
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  return found;
}

function recordImportElement(
  specifier: string,
  element: ts.ImportSpecifier,
  aliases: MutableAliases,
): void {
  const imported = element.propertyName?.text ?? element.name.text;
  const local = element.name.text;
  if (specifier === BOARD_MODULE && imported === "board") {
    aliases.boardNames.add(local);
  } else if (isHalModule(specifier)) {
    aliases.halImports.set(local, imported);
  }
}

function recordImport(node: ts.ImportDeclaration, aliases: MutableAliases): void {
  const bindings = node.importClause?.namedBindings;
  if (
    !ts.isStringLiteral(node.moduleSpecifier) ||
    bindings === undefined ||
    !ts.isNamedImports(bindings)
  ) {
    return;
  }
  for (const element of bindings.elements) {
    recordImportElement(node.moduleSpecifier.text, element, aliases);
  }
}

function recordBoardProperty(local: string, property: string, aliases: MutableAliases): void {
  if (property === "pins") {
    aliases.pinsNames.add(local);
  } else {
    aliases.busNames.set(local, property);
  }
}

function propertyNameText(name: ts.PropertyName | undefined, fallback: string): string | undefined {
  if (name === undefined) {
    return fallback;
  }
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

function recordBindingElement(element: ts.BindingElement, aliases: MutableAliases): void {
  if (!ts.isIdentifier(element.name)) {
    return;
  }
  const property = propertyNameText(element.propertyName, element.name.text);
  if (property !== undefined) {
    recordBoardProperty(element.name.text, property, aliases);
  }
}

function recordBindingPattern(pattern: ts.ObjectBindingPattern, aliases: MutableAliases): void {
  for (const element of pattern.elements) {
    recordBindingElement(element, aliases);
  }
}

function isBoardAccess(
  expr: ts.Expression,
  aliases: MutableAliases,
): expr is ts.PropertyAccessExpression {
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    aliases.boardNames.has(expr.expression.text)
  );
}

function recordVariable(
  { name, initializer }: ts.VariableDeclaration,
  aliases: MutableAliases,
): void {
  if (initializer === undefined) {
    return;
  }
  if (ts.isIdentifier(initializer) && aliases.boardNames.has(initializer.text)) {
    if (ts.isIdentifier(name)) {
      aliases.boardNames.add(name.text);
    } else if (ts.isObjectBindingPattern(name)) {
      recordBindingPattern(name, aliases);
    }
    return;
  }
  if (ts.isIdentifier(name) && isBoardAccess(initializer, aliases)) {
    recordBoardProperty(name.text, initializer.name.text, aliases);
  }
}

export function collectAliases(file: ts.SourceFile): FileAliases {
  const aliases: MutableAliases = {
    boardNames: new Set(),
    pinsNames: new Set(),
    busNames: new Map(),
    halImports: new Map(),
  };
  const nodes = descendants(file).toSorted((a, b) => a.pos - b.pos);
  for (const node of nodes) {
    if (ts.isImportDeclaration(node)) {
      recordImport(node, aliases);
    }
  }
  for (const node of nodes) {
    if (ts.isVariableDeclaration(node)) {
      recordVariable(node, aliases);
    }
  }
  return aliases;
}

export function isPinsExpression(expr: ts.Expression, aliases: FileAliases): boolean {
  if (ts.isIdentifier(expr)) {
    return aliases.pinsNames.has(expr.text);
  }
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    aliases.boardNames.has(expr.expression.text) &&
    expr.name.text === "pins"
  );
}

export function resolveBusName(expr: ts.Expression, aliases: FileAliases): string | undefined {
  if (ts.isIdentifier(expr)) {
    return aliases.busNames.get(expr.text);
  }
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    aliases.boardNames.has(expr.expression.text)
  ) {
    return expr.name.text;
  }
  return undefined;
}
