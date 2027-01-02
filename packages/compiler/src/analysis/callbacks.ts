import {
  type CallExpression,
  type Expression,
  type Node,
  SyntaxKind,
  isCallExpression,
  isPropertyAccessExpression,
} from "tsrs/ast";

import { children, filledArray, isFunctionNode, outermost } from "../ast.ts";
import type { FunctionNode, Project } from "../types.ts";
import { isLiveCallback } from "./streams.ts";

/** A call of a method on an array: `xs.find(isHot)`. */
export interface ArrayCall {
  readonly call: CallExpression;
  readonly receiver: Expression;
  readonly method: string;
}

/** Methods that change their array and return it. */
export const IN_PLACE_METHODS = new Set(["fill", "reverse", "sort", "copyWithin"]);

/** Methods whose result is a new array. */
export const COPYING_METHODS = new Set(["map", "filter", "slice", "concat", "splice"]);

/** `new Array(n).fill(v)` creates an array rather than changing one. */
export function arrayCallAt({ facts }: Project, node: Node): ArrayCall | undefined {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  if (filledArray(node) !== undefined) {
    return undefined;
  }
  const { expression: receiver, name } = node.expression;
  return facts.arrays.has(receiver) ? { call: node, receiver, method: name.text } : undefined;
}

/** Whether `node` is a function that runs in place: for an array method, a response or `until`. */
export function isInlineCallback(project: Project, node: Node): node is FunctionNode {
  if (!isFunctionNode(node)) {
    return false;
  }
  const { parent } = outermost(node);
  return (
    arrayCallAt(project, parent) !== undefined ||
    project.facts.conditions.has(node) ||
    isLiveCallback(project, node)
  );
}

/** Everything that runs as part of `root`: inline callbacks too, but no other functions. */
export function bodyDescendants(project: Project, root: Node): readonly Node[] {
  return children(root).flatMap((child) =>
    isFunctionNode(child) && !isInlineCallback(project, child)
      ? [child]
      : [child, ...bodyDescendants(project, child)],
  );
}

/** The function whose code `node` becomes a part of; `undefined` for the module body. */
export function ownerFunction(project: Project, node: Node): FunctionNode | undefined {
  let current = node.parent;
  while (current.kind !== SyntaxKind.SourceFile) {
    if (isFunctionNode(current) && !isInlineCallback(project, current)) {
      return current;
    }
    current = current.parent;
  }
  return undefined;
}
