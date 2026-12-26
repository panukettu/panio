import {
  type Expression,
  type NewExpression,
  type Node,
  NodeFlags,
  SyntaxKind,
  type VariableDeclaration,
  isArrayLiteralExpression,
  isArrowFunction,
  isAsExpression,
  isAwaitExpression,
  isBindingElement,
  isCallExpression,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isNewExpression,
  isNonNullExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isSatisfiesExpression,
} from "typescript/ast";

import type { ArrayNode, FunctionNode } from "./types.ts";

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

function isArrayConstructor(node: Node): node is NewExpression {
  return isNewExpression(node) && isIdentifier(node.expression) && node.expression.text === "Array";
}

/** `new Array<T>(length)` in `new Array<T>(length).fill(value)`. */
export function filledArray(node: Node): NewExpression | undefined {
  const callee = isCallExpression(node) ? node.expression : undefined;
  if (callee === undefined || !isPropertyAccessExpression(callee) || callee.name.text !== "fill") {
    return undefined;
  }
  const created = unwrap(callee.expression);
  return isArrayConstructor(created) ? created : undefined;
}

export function isArrayNode(node: Node): node is ArrayNode {
  return isArrayLiteralExpression(node) || filledArray(node) !== undefined;
}

/** What an array starts with: its elements, or the one value that fills it. */
export function arrayElements(node: ArrayNode): readonly Expression[] {
  return isArrayLiteralExpression(node) ? [...node.elements] : [...node.arguments];
}

/** Whether `a?.b` or `a?.b.c` can be `undefined` because of its `?.`. */
export function isOptionalChain(node: Node): boolean {
  return (
    isPropertyAccessExpression(node) &&
    (node.questionDotToken !== undefined || isOptionalChain(node.expression))
  );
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

export function containsCall(node: Node): boolean {
  return [node, ...ownDescendants(node)].some(isCallExpression);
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

/** The name of a member is not a reference to a variable that happens to share it. */
export function isMemberName(node: Node): boolean {
  const { parent } = node;
  return isPropertyAccessExpression(parent) || isPropertyAssignment(parent)
    ? parent.name === node
    : isBindingElement(parent) && parent.propertyName === node;
}

export function isConst(declaration: VariableDeclaration): boolean {
  return (declaration.parent.flags & NodeFlags.Const) !== 0;
}

export function isAsync(node: FunctionNode): boolean {
  return node.getModifiers()?.some(({ kind }) => kind === SyntaxKind.AsyncKeyword) ?? false;
}
