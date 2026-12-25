import {
  type Expression,
  type Node,
  NodeFlags,
  SyntaxKind,
  type VariableDeclaration,
  isArrowFunction,
  isAsExpression,
  isAwaitExpression,
  isFunctionDeclaration,
  isFunctionExpression,
  isNonNullExpression,
  isParenthesizedExpression,
  isSatisfiesExpression,
} from "typescript/ast";

import type { FunctionNode } from "./types.ts";

export type NodeHandler<Context, Result> = (context: Context, node: Node) => Result | undefined;

export type NodeHandlers<Context, Result> = Partial<
  Record<SyntaxKind, NodeHandler<Context, Result>>
>;

/** Pairs a type guard with a handler so dispatch maps stay fully typed. */
export function handle<Context, Target extends Node, Result>(
  guard: (node: Node) => node is Target,
  run: (context: Context, node: Target) => Result,
): NodeHandler<Context, Result> {
  return (context, node) => (guard(node) ? run(context, node) : undefined);
}

function innerExpression(node: Node): Expression | undefined {
  const isTransparent =
    isParenthesizedExpression(node) ||
    isAsExpression(node) ||
    isSatisfiesExpression(node) ||
    isNonNullExpression(node);
  return isTransparent ? node.expression : undefined;
}

/** Strips syntax without a runtime effect: parentheses, `as`, `satisfies` and `!`. */
export function unwrap(node: Node): Node {
  let current = node;
  let inner = innerExpression(current);
  while (inner !== undefined) {
    current = inner;
    inner = innerExpression(current);
  }
  return current;
}

export function isFunctionNode(node: Node): node is FunctionNode {
  return isFunctionDeclaration(node) || isArrowFunction(node) || isFunctionExpression(node);
}

export function children(node: Node): readonly Node[] {
  const found: Node[] = [];
  node.forEachChild((child) => {
    found.push(child);
  });
  return found;
}

export function descendants(root: Node): readonly Node[] {
  return children(root).flatMap((child) => [child, ...descendants(child)]);
}

/** Like `descendants`, but does not look inside nested functions. */
export function ownDescendants(root: Node): readonly Node[] {
  return children(root).flatMap((child) =>
    isFunctionNode(child) ? [child] : [child, ...ownDescendants(child)],
  );
}

export function containsAwait(root: Node): boolean {
  return isAwaitExpression(root) || ownDescendants(root).some(isAwaitExpression);
}

export function enclosingFunction(node: Node): FunctionNode | undefined {
  let current = node.parent;
  while (current.kind !== SyntaxKind.SourceFile) {
    if (isFunctionNode(current)) {
      return current;
    }
    current = current.parent;
  }
  return undefined;
}

export function isConst(declaration: VariableDeclaration): boolean {
  return (declaration.parent.flags & NodeFlags.Const) !== 0;
}

export function isAsync(node: FunctionNode): boolean {
  return node.getModifiers()?.some(({ kind }) => kind === SyntaxKind.AsyncKeyword) ?? false;
}
