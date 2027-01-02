import {
  type ArrayLiteralExpression,
  type BinaryExpression,
  type ElementAccessExpression,
  type Expression,
  type LabeledStatement,
  type NewExpression,
  type Node,
  NodeFlags,
  type PropertyAccessExpression,
  type Statement,
  SyntaxKind,
  type VariableDeclaration,
  isArrayLiteralExpression,
  isArrowFunction,
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isBreakStatement,
  isCallExpression,
  isConditionalExpression,
  isContinueStatement,
  isElementAccessExpression,
  isEnumDeclaration,
  isEnumMember,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isLabeledStatement,
  isNewExpression,
  isNonNullExpression,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPostfixUnaryExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isSatisfiesExpression,
  isSpreadElement,
} from "tsrs/ast";

import type { ArrayNode, ArrayPointer, ArraySource, FunctionNode } from "./types.ts";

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

export const TYPED_ARRAY_BYTES: ReadonlyMap<string, number> = new Map([
  ["Int8Array", 1],
  ["Uint8Array", 1],
  ["Int16Array", 2],
  ["Uint16Array", 2],
  ["Int32Array", 4],
  ["Uint32Array", 4],
  ["Float32Array", 4],
]);

export const TYPED_ARRAYS: ReadonlySet<string | undefined> = new Set(TYPED_ARRAY_BYTES.keys());

function constructsTyped(node: Node): node is NewExpression {
  return (
    isNewExpression(node) && isIdentifier(node.expression) && TYPED_ARRAYS.has(node.expression.text)
  );
}

/** `[a, b]` in `new Uint16Array([a, b])`, which only gives its elements a size. */
export function typedElements(node: Node): ArrayLiteralExpression | undefined {
  const [elements] = constructsTyped(node) ? (node.arguments ?? []) : [];
  return elements && isArrayLiteralExpression(elements) ? elements : undefined;
}

function transparentExpression(node: Node | undefined): Expression | undefined {
  if (node === undefined) {
    return undefined;
  }
  const isTransparent =
    isParenthesizedExpression(node) ||
    isAsExpression(node) ||
    isSatisfiesExpression(node) ||
    isNonNullExpression(node);
  return isTransparent ? node.expression : undefined;
}

function innerExpression(node: Node | undefined): Expression | undefined {
  return transparentExpression(node) ?? (node && typedElements(node));
}

/** Strips parentheses, `as`, `satisfies` and `!`, keeping `new TypedArray([...])` intact. */
export function unwrapSyntax(node: Node): Node {
  let current = node;
  let inner = transparentExpression(current);
  while (inner !== undefined) {
    current = inner;
    inner = transparentExpression(current);
  }
  return current;
}

/** Strips parentheses, `as`, `satisfies` and `!`, and the typed array around a literal. */
export function unwrap(node: Node): Node {
  let current = node;
  let inner = innerExpression(current);
  while (inner !== undefined) {
    current = inner;
    inner = innerExpression(current);
  }
  return current;
}

/** `node` with the syntax around it that `unwrap` strips. */
export function outermost(node: Node): Node {
  let current = node;
  while (innerExpression(current.parent) === current) {
    current = current.parent;
  }
  return current;
}

export function isFunctionNode(node: Node): node is FunctionNode {
  return isFunctionDeclaration(node) || isArrowFunction(node) || isFunctionExpression(node);
}

function constructs(node: Node, name: string): node is NewExpression {
  return isNewExpression(node) && isIdentifier(node.expression) && node.expression.text === name;
}

/** `new Uint8Array(length)`, and the same for the other sizes. */
export function isTypedArray(node: Node): node is NewExpression {
  return constructsTyped(node) && typedElements(node) === undefined;
}

/** `new Array<T>(length)` in `new Array<T>(length).fill(value)`. */
export function filledArray(node: Node): NewExpression | undefined {
  const callee = isCallExpression(node) ? node.expression : undefined;
  if (callee === undefined || !isPropertyAccessExpression(callee) || callee.name.text !== "fill") {
    return undefined;
  }
  const created = unwrap(callee.expression);
  return constructs(created, "Array") ? created : undefined;
}

/** Whether the source writes the array itself, unlike the result of a call. */
export function isArrayNode(node: Node): node is ArrayNode {
  return isArrayLiteralExpression(node) || isTypedArray(node) || filledArray(node) !== undefined;
}

/** Whether `source` is an array itself, rather than a name for one. */
export function isCreatedArray(source: ArraySource): source is ArrayNode {
  return isArrayLiteralExpression(source) || isCallExpression(source) || isNewExpression(source);
}

/** Whether `source` can stand for another array later. */
export function isArrayPointer(source: ArraySource): source is ArrayPointer {
  return !isCreatedArray(source) && !isParameterDeclaration(source);
}

/** Whether `node` is one of the two values of `a ? b : c`. */
export function isBranch(node: Node): boolean {
  return isConditionalExpression(node.parent) && node.parent.condition !== node;
}

/** Whether the source tells how many elements the array starts with, and what they are. */
export function isListed(node: ArrayNode): boolean {
  return isArrayNode(node) && !arrayElements(node).some(isSpreadElement);
}

/** What an array starts with: its elements, or the one value that fills it unless that is zero. */
export function arrayElements(node: ArrayNode): readonly Expression[] {
  if (isNewExpression(node)) {
    return [];
  }
  return isArrayLiteralExpression(node) ? [...node.elements] : [...node.arguments];
}

export type MemberNode = PropertyAccessExpression | ElementAccessExpression;

export function isMemberNode(node: Node): node is MemberNode {
  return isPropertyAccessExpression(node) || isElementAccessExpression(node);
}

/** Whether `a?.b`, `a?.[i]` or `a?.b.c` can be `undefined` because of its `?.`. */
export function isOptionalChain(node: Node): boolean {
  return (
    isMemberNode(node) && (node.questionDotToken !== undefined || isOptionalChain(node.expression))
  );
}

export function children(node: Node): readonly Node[] {
  const found: Node[] = [];
  node.forEachChild((child) => {
    found.push(child);
  });
  return found;
}

type Walk = "all" | "own";

function collect(root: Node, walk: Walk, found: Node[]): void {
  root.forEachChild((child) => {
    found.push(child);
    if (walk === "all" || !isFunctionNode(child)) {
      collect(child, walk, found);
    }
  });
}

/** The tree never changes, so the nodes below another one are only collected once. */
const COLLECTED = { all: new WeakMap<Node, Node[]>(), own: new WeakMap<Node, Node[]>() };

function collected(root: Node, walk: Walk): readonly Node[] {
  const known = COLLECTED[walk].get(root);
  if (known !== undefined) {
    return known;
  }
  const found: Node[] = [];
  collect(root, walk, found);
  COLLECTED[walk].set(root, found);
  return found;
}

export function descendants(root: Node): readonly Node[] {
  return collected(root, "all");
}

/** Like `descendants`, but does not look inside nested functions. */
export function ownDescendants(root: Node): readonly Node[] {
  return collected(root, "own");
}

export function contains(outer: Node, inner: Node): boolean {
  return (
    outer.pos <= inner.pos &&
    inner.end <= outer.end &&
    outer.getSourceFile() === inner.getSourceFile()
  );
}

export function containsAwait(root: Node): boolean {
  return isAwaitExpression(root) || ownDescendants(root).some(isAwaitExpression);
}

const STEPS = new Set([SyntaxKind.PlusPlusToken, SyntaxKind.MinusMinusToken]);

const LOGICAL_ASSIGNMENTS = new Set([
  SyntaxKind.AmpersandAmpersandEqualsToken,
  SyntaxKind.BarBarEqualsToken,
  SyntaxKind.QuestionQuestionEqualsToken,
]);

export function isLogicalAssignment(kind: SyntaxKind): boolean {
  return LOGICAL_ASSIGNMENTS.has(kind);
}

export function isValueAssignment(kind: SyntaxKind): boolean {
  return kind === SyntaxKind.EqualsToken || LOGICAL_ASSIGNMENTS.has(kind);
}

export function isComma(node: Node): node is BinaryExpression {
  return isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.CommaToken;
}

function isAssignment(node: Node): node is BinaryExpression {
  const kind = isBinaryExpression(node) ? node.operatorToken.kind : SyntaxKind.Unknown;
  return kind >= SyntaxKind.FirstAssignment && kind <= SyntaxKind.LastAssignment;
}

/** What `node` assigns to or steps. */
export function writtenTarget(node: Node): Node | undefined {
  if (isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node)) {
    return STEPS.has(node.operator) ? unwrap(node.operand) : undefined;
  }
  return isAssignment(node) ? unwrap(node.left) : undefined;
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

export interface LabeledTarget {
  readonly labels: readonly string[];
  readonly statement: Statement;
}

/** Collects stacked labels such as `a: b: for (...)` onto the statement they label. */
export function peelLabels(node: LabeledStatement): LabeledTarget {
  const labels: string[] = [];
  let current: Statement = node;
  while (isLabeledStatement(current)) {
    labels.push(current.label.text);
    current = current.statement;
  }
  return { labels, statement: current };
}

/** Whether `node` is the label identifier of a labeled statement, `break` or `continue`. */
export function isLabelName(node: Node): boolean {
  const { parent } = node;
  const isJump = isBreakStatement(parent) || isContinueStatement(parent);
  return (isLabeledStatement(parent) || isJump) && parent.label === node;
}

/** The name of a member or label is not a reference to a variable that happens to share it. */
export function isMemberName(node: Node): boolean {
  if (isLabelName(node)) {
    return true;
  }
  const { parent } = node;
  if (
    isPropertyAccessExpression(parent) ||
    isPropertyAssignment(parent) ||
    isEnumDeclaration(parent) ||
    isEnumMember(parent)
  ) {
    return parent.name === node;
  }
  return isBindingElement(parent) && parent.propertyName === node;
}

export function isConst(declaration: VariableDeclaration): boolean {
  return (declaration.parent.flags & NodeFlags.Const) !== 0;
}

export function isAsync(node: FunctionNode): boolean {
  return node.getModifiers()?.some(({ kind }) => kind === SyntaxKind.AsyncKeyword) ?? false;
}
