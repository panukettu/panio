import {
  type Identifier,
  type Node,
  SyntaxKind,
  isArrayLiteralExpression,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isIdentifier,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isSpreadElement,
  isTemplateExpression,
} from "tsrs/ast";

import { arrayHome, arraySource, changeAt } from "../analysis/arrays.ts";
import { arrayCallAt, bodyDescendants, isInlineCallback } from "../analysis/callbacks.ts";
import { evaluate } from "../analysis/constants.ts";
import { accessKey, entryOf, isArrayIndex, isImmutable, resolveRef } from "../analysis/refs.ts";
import { isWrite } from "../analysis/streams.ts";
import {
  contains,
  isCreatedArray,
  isMemberName,
  isMemberNode,
  isValueAssignment,
  outermost,
  ownDescendants,
  unwrap,
  writtenTarget,
} from "../ast.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, ArraySource, Codegen, FunctionScope, MemberRef } from "../types.ts";
import { isPromiseCall } from "./promises.ts";

/** What an expression does besides computing its value. */
interface Effects {
  /** Whether it runs code that can change what is not local, or that the outside sees. */
  readonly isImpure: boolean;
  /** Whether it reads something that such code can change. */
  readonly readsShared: boolean;
  /** Variables and arrays of the function around it that its callbacks change. */
  readonly written: ReadonlySet<Node | undefined>;
  readonly named: ReadonlySet<Node | undefined>;
}

function isImpureMethod({ owner, name }: MemberRef, isInCallback: boolean): boolean {
  if (owner.kind === "instance" && owner.className === "Channel") {
    return name !== "isEmpty" && name !== "isFull";
  }
  return isInCallback && owner.kind !== "global";
}

/** User code and channels can change what other operands read; awaited calls run beforehand. */
function isImpureCall(analysis: Analysis, node: Node, isInCallback: boolean): boolean {
  if (!isCallExpression(node) || isAwaitExpression(node.parent)) {
    return false;
  }
  const callee = resolveRef(analysis, node.expression);
  switch (callee?.kind) {
    case "function": {
      return true;
    }
    case "builtin": {
      return isInCallback && callee.name === "log";
    }
    case "member": {
      return isImpureMethod(callee, isInCallback);
    }
    default: {
      return false;
    }
  }
}

/** Whether an array method calls a function by its name. */
export function callsNamed(analysis: Analysis, node: Node): boolean {
  const { project } = analysis;
  return [...(arrayCallAt(project, node)?.call.arguments ?? [])].some((argument) => {
    const ref = resolveRef(analysis, argument);
    return ref?.kind === "function" && !isInlineCallback(project, ref.node);
  });
}

/** An array that only the code of this function can reach, and only by one name. */
function isPrivate({ analysis, ownership }: Codegen, source: ArraySource): boolean {
  return (
    isCreatedArray(source) &&
    arrayHome(analysis, source) !== undefined &&
    analysis.heap?.shared.has(source) !== true &&
    !ownership.passedArrays.has(source)
  );
}

/**
 * Passing an array on does not look at it, unless a state field can get another one. A length can be
 * one that never changes.
 */
function isArrayRead(analysis: Analysis, node: Node, source: ArraySource): boolean {
  const { project, resized } = analysis;
  const outer = outermost(node);
  const { parent } = outer;
  const key =
    isMemberNode(parent) && parent.expression === outer ? accessKey(analysis, parent) : undefined;
  if (key === "BYTES_PER_ELEMENT") {
    return false;
  }
  const isLength = key === "length" || key === "byteLength";
  const isPassed = isCallExpression(parent) && arrayCallAt(project, parent) === undefined;
  return isLength ? resized.has(source) : !isPassed || isPropertyAssignment(source);
}

function isSharedArray(codegen: Codegen, source: ArraySource): boolean {
  const { analysis } = codegen;
  const isFixed =
    isCreatedArray(source) && isImmutable(analysis, source) && !analysis.resized.has(source);
  return !isFixed && !isPrivate(codegen, source);
}

function readsShared(codegen: Codegen, node: Node): boolean {
  const ref = resolveRef(codegen.analysis, isCallExpression(node) ? node.expression : node);
  const source = arraySource(ref);
  if (source !== undefined) {
    return isArrayRead(codegen.analysis, node, source) && isSharedArray(codegen, source);
  }
  return ref?.kind === "stateField" || (ref?.kind === "member" && ref.owner.kind !== "global");
}

function namedBy(analysis: Analysis, node: Identifier): Node | undefined {
  const binding = resolveBinding(analysis.project, node);
  const declaration = binding?.kind === "declaration" ? binding.node : undefined;
  return arraySource(resolveRef(analysis, node)) ?? declaration;
}

function localFieldOwner(analysis: Analysis, node: Node): Node | undefined {
  const isField =
    isMemberNode(node) &&
    accessKey(analysis, node) !== undefined &&
    resolveRef(analysis, node) === undefined;
  return isField ? unwrap(node.expression) : undefined;
}

/**
 * The variable or array that `target` changes if only this function knows it, or if `operand` creates
 * it; `undefined` if it is shared.
 */
function changedLocal(codegen: Codegen, operand: Node, target: Node): Node | undefined {
  const { analysis } = codegen;
  const node = isArrayIndex(analysis, target) ? unwrap(target.expression) : target;
  const array = arraySource(resolveRef(analysis, node));
  if (array !== undefined) {
    return isPrivate(codegen, array) || contains(operand, array) ? array : undefined;
  }
  if (isIdentifier(node)) {
    return namedBy(analysis, node);
  }
  const owner = localFieldOwner(analysis, node);
  return owner && changedLocal(codegen, operand, owner);
}

function effectsOf(codegen: Codegen, operand: Node): Effects {
  const { analysis } = codegen;
  const nodes = [operand, ...bodyDescendants(analysis.project, operand)].filter(
    (node) => !isIdentifier(node) || !isMemberName(node),
  );
  const own = new Set([operand, ...ownDescendants(operand)]);
  const targets = nodes
    .map((node) => writtenTarget(node) ?? changeAt(analysis, node)?.receiver)
    .filter((target) => target !== undefined);
  const changed = targets.map((target) => changedLocal(codegen, operand, target));
  return {
    isImpure:
      changed.includes(undefined) ||
      nodes.some(
        (node) => isImpureCall(analysis, node, !own.has(node)) || callsNamed(analysis, node),
      ),
    readsShared: nodes.some((node) => readsShared(codegen, node)),
    written: new Set(changed.filter((source) => source && !contains(operand, source))),
    named: new Set(nodes.filter(isIdentifier).map((name) => namedBy(analysis, name))),
  };
}

/** Whether `a` changes a variable or array that `b` names. */
function writesTo(b: Effects, a: Effects): boolean {
  return [...a.written].some((source) => b.named.has(source));
}

/** Whether `b` can get another value, or do something else, depending on when `a` runs. */
function dependsOn(b: Effects, a: Effects): boolean {
  return (a.isImpure && (b.isImpure || b.readsShared)) || writesTo(b, a);
}

export function canChange(codegen: Codegen, node: Node, other: Node): boolean {
  return dependsOn(effectsOf(codegen, node), effectsOf(codegen, other));
}

/** An expression for an object, and whether other code can have the arrays in it as well. */
interface ObjectRead {
  readonly node: Node;
  readonly isShared: boolean;
}

/** Whether `other` can change what is in an object, after `node` has got it. */
export function canChangeObject(
  codegen: Codegen,
  { node, isShared }: ObjectRead,
  other: Node,
): boolean {
  const effects = effectsOf(codegen, other);
  return (isShared && effects.isImpure) || writesTo(effectsOf(codegen, node), effects);
}

/** C may evaluate operands in any order, JavaScript goes left to right. */
export function checkOperandOrder(
  { codegen }: FunctionScope,
  node: Node,
  operands: readonly Node[],
): void {
  const effects = operands.map((operand) => effectsOf(codegen, operand));
  const isAmbiguous = effects.some((first) =>
    effects.some((other) => other !== first && dependsOn(other, first)),
  );
  if (isAmbiguous) {
    const message =
      "the order of these calls is not defined in C; store each result in a `const` first";
    codegen.analysis.reporter.error(node, "EVALUATION_ORDER", message);
  }
}

/** The values of options that are written in the call, each of which is an operand of its own. */
export function optionValues(options: Node): readonly Node[] {
  const node = unwrap(options);
  return isObjectLiteralExpression(node)
    ? node.properties.flatMap((property) => entryOf(property)?.value ?? [])
    : [options];
}

/** What changes if operands are used after all of them have run. */
export interface LateEffects {
  /** Operands that one behind them can change. */
  readonly changed: readonly Node[];
}

export function lateEffects({ codegen }: FunctionScope, operands: readonly Node[]): LateEffects {
  const effects = operands.map((operand) => effectsOf(codegen, operand));
  const changed = operands.filter((_, index) => {
    const [own, ...later] = effects.slice(index);
    return own !== undefined && later.some((other) => dependsOn(own, other));
  });
  return { changed };
}

/** Whether `operand` spreads an array that an operand behind it can change. */
function isReadLate(codegen: Codegen, operand: Node, later: readonly Node[]): boolean {
  const spread = isSpreadElement(operand) ? operand.expression : undefined;
  const source = spread && arraySource(resolveRef(codegen.analysis, spread));
  if (source === undefined || contains(operand, source)) {
    return false;
  }
  return later.some((other) => canChange(codegen, operand, other));
}

/** C copies the elements of a spread array after it has evaluated all operands. */
export function checkLateReads(
  { codegen }: FunctionScope,
  node: Node,
  operands: readonly Node[],
): void {
  if (operands.some((operand, index) => isReadLate(codegen, operand, operands.slice(index + 1)))) {
    const message =
      "a later argument can change the array that is spread here; store its result in a `const` first";
    codegen.analysis.reporter.error(node, "EVALUATION_ORDER", message);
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
  if (kind === SyntaxKind.CommaToken || isValueAssignment(kind)) {
    return true;
  }
  return !SHORT_CIRCUITS.has(kind) && evaluate(analysis, parent.left) !== undefined;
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
  [SyntaxKind.VoidExpression]: isAllowed,
  [SyntaxKind.SpreadElement]: isAllowed,
  [SyntaxKind.TemplateSpan]: isAllowed,
  [SyntaxKind.TemplateExpression]: isFirstSpan,
  [SyntaxKind.BinaryExpression]: isAwaitableOperand,
  [SyntaxKind.ConditionalExpression]: (_, parent, child) =>
    isConditionalExpression(parent) && child === parent.condition,
  /* What an operation gets is in the same memory as the results of those before it. A write copies
   * its text out of there first. */
  [SyntaxKind.CallExpression]: (analysis, parent, child) =>
    isCallExpression(parent) &&
    !isAwaitExpression(parent.parent) &&
    (child === parent.expression || isConstantUpTo(analysis, [...parent.arguments], child)) &&
    (!isPromiseCall(analysis, parent) || isWrite(analysis.project, parent)),
  [SyntaxKind.ElementAccessExpression]: (_, parent, child) =>
    isElementAccessExpression(parent) && child === parent.expression,
  [SyntaxKind.ArrayLiteralExpression]: (analysis, parent, child) =>
    isArrayLiteralExpression(parent) && isConstantUpTo(analysis, [...parent.elements], child),
};

/** Statements that evaluate their expression first. */
const AWAIT_STATEMENTS = new Set([
  SyntaxKind.ExpressionStatement,
  SyntaxKind.VariableDeclaration,
  SyntaxKind.ReturnStatement,
  SyntaxKind.IfStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.ForOfStatement,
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
