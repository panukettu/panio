import {
  type Identifier,
  type Node,
  isCallExpression,
  isElementAccessExpression,
  isExportSpecifier,
  isForOfStatement,
  isIdentifier,
  isImportSpecifier,
  isPropertyAccessExpression,
  isVariableDeclaration,
} from "typescript/ast";

import { isConst, isMemberName, outermost, typedElements, writtenTarget } from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, ArrayNode } from "../types.ts";
import { transferAt } from "./transfers.ts";

/** Whether `parent` reads an element or the length of `node`, or passes it to another module. */
function readsPart(node: Node, parent: Node): boolean {
  if (isElementAccessExpression(parent) && parent.expression === node) {
    return writtenTarget(outermost(parent).parent) !== parent;
  }
  if (isPropertyAccessExpression(parent)) {
    return parent.name.text === "length";
  }
  return isImportSpecifier(parent) || isExportSpecifier(parent);
}

function isReadHere(analysis: Analysis, use: Identifier): boolean {
  const node = outermost(use);
  const { parent } = node;
  if (isCallExpression(parent)) {
    return transferAt(analysis, parent)?.tx === node;
  }
  return (isForOfStatement(parent) && parent.expression === node) || readsPart(node, parent);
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
