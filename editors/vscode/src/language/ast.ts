import {
  type BindingElement,
  type Expression,
  type ImportDeclaration,
  type ImportSpecifier,
  type Node,
  type ObjectBindingPattern,
  type PropertyAccessExpression,
  type PropertyName,
  ScriptKind,
  type SourceFile,
  type VariableDeclaration,
  isIdentifier,
  isImportDeclaration,
  isNamedImports,
  isObjectBindingPattern,
  isPropertyAccessExpression,
  isStringLiteral,
  isVariableDeclaration,
} from "tsrs/ast";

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

export function scriptKindFor(fileName: string): ScriptKind {
  return fileName.endsWith(".json") ? ScriptKind.JSON : ScriptKind.TS;
}

/** The deepest node that contains or touches `position`. */
export function nodeAt(file: SourceFile, position: number): Node {
  let node: Node = file;
  let next: Node | undefined = file;
  while (next !== undefined) {
    node = next;
    next = node.forEachChild((child) =>
      child.pos <= position && position <= child.end ? child : undefined,
    );
  }
  return node;
}

export function descendants(root: Node): readonly Node[] {
  const found: Node[] = [];
  const pending = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    found.push(node);
    node.forEachChild((child) => {
      pending.push(child);
    });
  }
  return found;
}

function recordImportElement(
  specifier: string,
  element: ImportSpecifier,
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

function recordImport(node: ImportDeclaration, aliases: MutableAliases): void {
  const bindings = node.importClause?.namedBindings;
  if (
    !isStringLiteral(node.moduleSpecifier) ||
    bindings === undefined ||
    !isNamedImports(bindings)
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

function propertyNameText(name: PropertyName | undefined, fallback: string): string | undefined {
  if (name === undefined) {
    return fallback;
  }
  return isIdentifier(name) || isStringLiteral(name) ? name.text : undefined;
}

function recordBindingElement(element: BindingElement, aliases: MutableAliases): void {
  if (element.name === undefined || !isIdentifier(element.name)) {
    return;
  }
  const property = propertyNameText(element.propertyName, element.name.text);
  if (property !== undefined) {
    recordBoardProperty(element.name.text, property, aliases);
  }
}

function recordBindingPattern(pattern: ObjectBindingPattern, aliases: MutableAliases): void {
  for (const element of pattern.elements) {
    recordBindingElement(element, aliases);
  }
}

function isBoardAccess(
  expr: Expression,
  aliases: MutableAliases,
): expr is PropertyAccessExpression {
  return (
    isPropertyAccessExpression(expr) &&
    isIdentifier(expr.expression) &&
    aliases.boardNames.has(expr.expression.text)
  );
}

function recordVariable({ name, initializer }: VariableDeclaration, aliases: MutableAliases): void {
  if (initializer === undefined) {
    return;
  }
  if (isIdentifier(initializer) && aliases.boardNames.has(initializer.text)) {
    if (isIdentifier(name)) {
      aliases.boardNames.add(name.text);
    } else if (isObjectBindingPattern(name)) {
      recordBindingPattern(name, aliases);
    }
    return;
  }
  if (isIdentifier(name) && isBoardAccess(initializer, aliases)) {
    recordBoardProperty(name.text, initializer.name.text, aliases);
  }
}

export function collectAliases(file: SourceFile): FileAliases {
  const aliases: MutableAliases = {
    boardNames: new Set(),
    pinsNames: new Set(),
    busNames: new Map(),
    halImports: new Map(),
  };
  const nodes = descendants(file).toSorted((a, b) => a.pos - b.pos);
  for (const node of nodes) {
    if (isImportDeclaration(node)) {
      recordImport(node, aliases);
    }
  }
  for (const node of nodes) {
    if (isVariableDeclaration(node)) {
      recordVariable(node, aliases);
    }
  }
  return aliases;
}

export function isPinsExpression(expr: Expression, aliases: FileAliases): boolean {
  if (isIdentifier(expr)) {
    return aliases.pinsNames.has(expr.text);
  }
  return (
    isPropertyAccessExpression(expr) &&
    isIdentifier(expr.expression) &&
    aliases.boardNames.has(expr.expression.text) &&
    expr.name.text === "pins"
  );
}

export function resolveBusName(expr: Expression, aliases: FileAliases): string | undefined {
  if (isIdentifier(expr)) {
    return aliases.busNames.get(expr.text);
  }
  if (
    isPropertyAccessExpression(expr) &&
    isIdentifier(expr.expression) &&
    aliases.boardNames.has(expr.expression.text)
  ) {
    return expr.name.text;
  }
  return undefined;
}
