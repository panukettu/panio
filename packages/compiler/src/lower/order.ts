import {
  type Node,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isTemplateExpression,
} from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { isImmutable, resolveRef } from "../analysis/refs.ts";
import { enclosingFunction, ownDescendants } from "../ast.ts";
import type { Analysis, FunctionScope } from "../types.ts";

/** User code and channels can change what other operands read; awaited calls run beforehand. */
function hasSideEffects(analysis: Analysis, node: Node): boolean {
  const isDirect = isCallExpression(node) && !isAwaitExpression(node.parent);
  const callee = isDirect ? resolveRef(analysis, node.expression) : undefined;
  const isChannel =
    callee?.kind === "member" &&
    callee.owner.kind === "instance" &&
    callee.owner.className === "Channel";
  return callee?.kind === "function" || isChannel;
}

/** Whether a function that is called can change the element that `node` reads. */
function readsSharedElement(analysis: Analysis, node: Node): boolean {
  const ref = isElementAccessExpression(node) ? resolveRef(analysis, node.expression) : undefined;
  return (
    ref?.kind === "array" &&
    enclosingFunction(ref.node) === undefined &&
    !isImmutable(analysis.project, ref.node)
  );
}

/** Locals are private to their function, so only shared state and devices can change. */
function readsShared(analysis: Analysis, node: Node): boolean {
  const ref = resolveRef(analysis, isCallExpression(node) ? node.expression : node);
  const isMember = ref?.kind === "member" && ref.owner.kind !== "global";
  return isMember || ref?.kind === "stateField" || readsSharedElement(analysis, node);
}

function someNode(node: Node, test: (node: Node) => boolean): boolean {
  return [node, ...ownDescendants(node)].some(test);
}

/** C may evaluate operands in any order, JavaScript goes left to right. */
export function checkOperandOrder(
  { codegen: { analysis } }: FunctionScope,
  node: Node,
  operands: readonly Node[],
): void {
  const isImpure = (child: Node): boolean => hasSideEffects(analysis, child);
  const isUnstable = (child: Node): boolean => isImpure(child) || readsShared(analysis, child);
  const first = operands.find((operand) => someNode(operand, isImpure));
  const others = operands.filter((operand) => operand !== first);
  if (first !== undefined && others.some((operand) => someNode(operand, isUnstable))) {
    const message =
      "the order of these calls is not defined in C; store each result in a `const` first";
    analysis.reporter.error(node, "EVALUATION_ORDER", message);
  }
}

const SHORT_CIRCUITS = new Set([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
]);

type AwaitParentRule = (analysis: Analysis, parent: Node, child: Node) => boolean;

function isConstantUpTo(analysis: Analysis, nodes: readonly Node[], child: Node): boolean {
  return nodes
    .slice(0, nodes.indexOf(child))
    .every((operand) => evaluate(analysis, operand) !== undefined);
}

function isAwaitableOperand(analysis: Analysis, parent: Node, child: Node): boolean {
  if (!isBinaryExpression(parent) || child === parent.left) {
    return true;
  }
  const { kind } = parent.operatorToken;
  const isShortCircuit = SHORT_CIRCUITS.has(kind);
  return (
    kind === SyntaxKind.EqualsToken ||
    (!isShortCircuit && evaluate(analysis, parent.left) !== undefined)
  );
}

const isAllowed: AwaitParentRule = () => true;

function isFirstSpan(analysis: Analysis, parent: Node, child: Node): boolean {
  const spans = isTemplateExpression(parent) ? [...parent.templateSpans] : [];
  const previous = spans.filter(({ pos }) => pos < child.pos);
  return previous.every(({ expression }) => evaluate(analysis, expression) !== undefined);
}

/** Expressions around an `await` whose other operands are not evaluated before it. */
const AWAIT_PARENTS: Partial<Record<SyntaxKind, AwaitParentRule>> = {
  [SyntaxKind.ParenthesizedExpression]: isAllowed,
  [SyntaxKind.AsExpression]: isAllowed,
  [SyntaxKind.SatisfiesExpression]: isAllowed,
  [SyntaxKind.NonNullExpression]: isAllowed,
  [SyntaxKind.PropertyAccessExpression]: isAllowed,
  [SyntaxKind.PrefixUnaryExpression]: isAllowed,
  [SyntaxKind.TemplateSpan]: isAllowed,
  [SyntaxKind.TemplateExpression]: isFirstSpan,
  [SyntaxKind.BinaryExpression]: isAwaitableOperand,
  [SyntaxKind.ConditionalExpression]: (_, parent, child) =>
    isConditionalExpression(parent) && child === parent.condition,
  [SyntaxKind.CallExpression]: (analysis, parent, child) =>
    isCallExpression(parent) &&
    !isAwaitExpression(parent.parent) &&
    isConstantUpTo(analysis, [...parent.arguments], child),
};

/** Statements that evaluate their expression first. */
const AWAIT_STATEMENTS = new Set([
  SyntaxKind.ExpressionStatement,
  SyntaxKind.VariableDeclaration,
  SyntaxKind.ReturnStatement,
  SyntaxKind.IfStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.SwitchStatement,
  SyntaxKind.ArrowFunction,
]);

/**
 * An `await` splits its statement into two halves. Values computed before it would be lost, so
 * nothing but constants may be evaluated earlier in the same statement.
 */
export function isAwaitFirst(analysis: Analysis, node: Node): boolean {
  let child = node;
  while (!AWAIT_STATEMENTS.has(child.parent.kind)) {
    const { parent } = child;
    if (AWAIT_PARENTS[parent.kind]?.(analysis, parent, child) !== true) {
      return false;
    }
    child = parent;
  }
  return true;
}
