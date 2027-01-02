import {
  type CallExpression,
  type Identifier,
  type Node,
  isCallExpression,
  isElementAccessExpression,
  isExportSpecifier,
  isForOfStatement,
  isIdentifier,
  isImportSpecifier,
  isObjectBindingPattern,
  isPropertyAccessExpression,
  isVariableDeclaration,
} from "tsrs/ast";

import {
  isConst,
  isMemberName,
  isMemberNode,
  outermost,
  typedElements,
  writtenTarget,
} from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, ArrayNode } from "../types.ts";
import { accessKey, elementKey, resolveRef } from "./refs.ts";
import { transferAt } from "./transfers.ts";

const READ_PROPERTIES = new Set(["length", "byteLength", "BYTES_PER_ELEMENT"]);

const READ_METHODS = new Set([
  "at",
  "forEach",
  "find",
  "findLast",
  "findIndex",
  "findLastIndex",
  "some",
  "every",
  "includes",
  "indexOf",
  "lastIndexOf",
  "reduce",
  "reduceRight",
  "join",
  "map",
  "filter",
  "slice",
]);

function isReadMethod(analysis: Analysis, node: Node, parent: Node): boolean {
  if (!isMemberNode(parent) || parent.expression !== node) {
    return false;
  }
  const outer = outermost(parent);
  const key = accessKey(analysis, parent);
  return (
    isCallExpression(outer.parent) &&
    outer.parent.expression === outer &&
    key !== undefined &&
    READ_METHODS.has(key)
  );
}

function readsDestructured(analysis: Analysis, node: Node, parent: Node): boolean {
  if (!isVariableDeclaration(parent) || parent.initializer !== node) {
    return false;
  }
  return (
    isObjectBindingPattern(parent.name) &&
    [...parent.name.elements].every((el) => READ_PROPERTIES.has(elementKey(el, analysis) ?? ""))
  );
}

function isArrayIsArray(analysis: Analysis, call: CallExpression): boolean {
  const callee = resolveRef(analysis, call.expression);
  return (
    callee?.kind === "member" &&
    callee.owner.kind === "global" &&
    callee.owner.name === "Array" &&
    callee.name === "isArray"
  );
}

function readsElement(node: Node, parent: Node): boolean {
  if (!isElementAccessExpression(parent) || parent.expression !== node) {
    return false;
  }
  const outer = outermost(parent);
  const isCall = isCallExpression(outer.parent) && outer.parent.expression === outer;
  return !isCall && writtenTarget(outer.parent) !== parent;
}

/** Whether `parent` reads an element, property, or method of `node`, or passes it to another module. */
function readsPart(analysis: Analysis, node: Node, parent: Node): boolean {
  if (
    isReadMethod(analysis, node, parent) ||
    readsDestructured(analysis, node, parent) ||
    readsElement(node, parent)
  ) {
    return true;
  }
  if (isPropertyAccessExpression(parent)) {
    return READ_PROPERTIES.has(parent.name.text);
  }
  return isImportSpecifier(parent) || isExportSpecifier(parent);
}

function isReadHere(analysis: Analysis, use: Identifier): boolean {
  const node = outermost(use);
  const { parent } = node;
  if (isCallExpression(parent)) {
    return transferAt(analysis, parent)?.tx === node || isArrayIsArray(analysis, parent);
  }
  return (
    (isForOfStatement(parent) && parent.expression === node) || readsPart(analysis, node, parent)
  );
}

/** The names in the program by what they stand for. */
function usesOf(analysis: Analysis, nodes: readonly Node[]) {
  const names = nodes.filter(isIdentifier).filter((node) => !isMemberName(node));
  return Map.groupBy(names, (node) => {
    const binding = resolveBinding(analysis.project, node);
    return binding?.kind === "declaration" ? binding.node : undefined;
  });
}

/** Whether `node` is the array of `const name = new Uint16Array([...])`. */
function isTable(node: Node): boolean {
  const { parent } = outermost(node);
  const isNamed = typedElements(node) !== undefined && isVariableDeclaration(parent);
  return isNamed && isConst(parent) && isIdentifier(parent.name);
}

/**
 * The arrays such as `const code = new Uint16Array([9000, 4500])` that the program only reads. A
 * typed array has no `readonly` type that says so.
 */
export function constantTables(analysis: Analysis, nodes: readonly Node[]): ReadonlySet<ArrayNode> {
  const tables = nodes.filter(isTable);
  if (tables.length === 0) {
    return new Set();
  }
  const uses = usesOf(analysis, nodes);
  const read = tables.filter((node) => {
    const { parent } = outermost(node);
    const found = isVariableDeclaration(parent) ? uses.get(parent) : undefined;
    return found?.every((use) => use.parent === parent || isReadHere(analysis, use)) !== false;
  });
  return new Set(read.flatMap((node) => typedElements(node) ?? []));
}
