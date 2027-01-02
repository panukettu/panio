import {
  type CallExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isIdentifier,
  isNewExpression,
  isNumericLiteral,
  isPostfixUnaryExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isTemplateExpression,
  isTemplateSpan,
} from "tsrs/ast";

import {
  descendants,
  isComma,
  isFunctionNode,
  isMemberNode,
  isOptionalChain,
  outermost,
  unwrap,
} from "../ast.ts";
import { isNumeric, isOptional, isScalar, isString, optionalPlace } from "../ctypes.ts";
import type { Analysis, TypeFact } from "../types.ts";
import { arrayCallAt } from "./callbacks.ts";
import { evaluate, isValidCodePoint } from "./constants.ts";
import { isWrittenAsJson } from "./json.ts";
import { isResponse, resolveRef, rootOf } from "./refs.ts";
import { socketMethod } from "./sockets.ts";
import { isPlainRecord, isWrite } from "./streams.ts";
import { textDevice, transferAt } from "./transfers.ts";

export function isText(fact: TypeFact | undefined): boolean {
  return fact !== undefined && (isString(fact) || isScalar(fact, "symbol"));
}

export function isNumberFact(fact: TypeFact | undefined): boolean {
  return (
    fact !== undefined && (fact.kind === "number" || (fact.kind === "scalar" && isNumeric(fact)))
  );
}

/** Whether `node` formats a number with `toFixed` or `toString`, which builds text at runtime. */
export function isNumberFormat({ project }: Analysis, node: Node): boolean {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) {
    return false;
  }
  const { expression } = node;
  if (isOptionalChain(expression)) {
    return false;
  }
  const { text: method } = expression.name;
  if (method !== "toFixed" && method !== "toString") {
    return false;
  }
  return isNumberFact(project.facts.ofNode.get(expression.expression));
}

export function isConcatenation(
  { project }: Analysis,
  node: Node,
  kind = SyntaxKind.PlusToken,
): boolean {
  if (!isBinaryExpression(node) || node.operatorToken.kind !== kind) {
    return false;
  }
  const { ofNode } = project.facts;
  return [node.left, node.right].some((side) => isText(ofNode.get(side)));
}

export function isJoin({ project }: Analysis, node: Node): boolean {
  return arrayCallAt(project, node)?.method === "join";
}

export function stringFactoryMethod(
  analysis: Analysis,
  node: Node,
): "fromCharCode" | "fromCodePoint" | undefined {
  if (!isCallExpression(node)) {
    return undefined;
  }
  const callee = resolveRef(analysis, node.expression);
  const isStringStatic =
    callee?.kind === "member" && callee.owner.kind === "global" && callee.owner.name === "String";
  if (!isStringStatic) {
    return undefined;
  }
  return callee.name === "fromCharCode" || callee.name === "fromCodePoint"
    ? callee.name
    : undefined;
}

export function isGlobalStringCall(analysis: Analysis, node: Node): node is CallExpression {
  if (!isCallExpression(node)) {
    return false;
  }
  const callee = resolveRef(analysis, node.expression);
  return callee?.kind === "global" && callee.name === "String";
}

export function stringConversionArg(analysis: Analysis, node: Node): Node | undefined {
  return isGlobalStringCall(analysis, node) && node.arguments.length === 1
    ? node.arguments[0]
    : undefined;
}

function hasInvalidCodePoint(analysis: Analysis, node: CallExpression): boolean {
  return node.arguments.some((arg) => {
    const value = evaluate(analysis, arg);
    return typeof value === "number" && !isValidCodePoint(value);
  });
}

function isCodeFactory(analysis: Analysis, node: Node): boolean {
  if (!isCallExpression(node)) {
    return false;
  }
  const method = stringFactoryMethod(analysis, node);
  if (method === "fromCharCode") {
    return true;
  }
  return method === "fromCodePoint" && !hasInvalidCodePoint(analysis, node);
}

function isNumberOrOptional(fact: TypeFact | undefined): boolean {
  if (fact === undefined) {
    return false;
  }
  if (isNumberFact(fact) || fact.kind === "maybeNumber") {
    return true;
  }
  return isOptional(fact) && isNumberFact(optionalPlace(fact));
}

const NUMERIC_BINARY_OPS = new Set([
  SyntaxKind.MinusToken,
  SyntaxKind.AsteriskToken,
  SyntaxKind.SlashToken,
  SyntaxKind.PercentToken,
  SyntaxKind.AsteriskAsteriskToken,
  SyntaxKind.LessThanLessThanToken,
  SyntaxKind.GreaterThanGreaterThanToken,
  SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
  SyntaxKind.AmpersandToken,
  SyntaxKind.BarToken,
  SyntaxKind.CaretToken,
]);

const LOGICAL_BINARY_OPS = new Set([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
]);

function isNumericNode(analysis: Analysis, target: Node): boolean {
  if (isNumericLiteral(target) || isPostfixUnaryExpression(target)) {
    return true;
  }
  if (isPrefixUnaryExpression(target)) {
    return target.operator !== SyntaxKind.ExclamationToken;
  }
  if (isBinaryExpression(target)) {
    const { kind } = target.operatorToken;
    return (
      NUMERIC_BINARY_OPS.has(kind) ||
      (kind === SyntaxKind.PlusToken && !isConcatenation(analysis, target))
    );
  }
  return typeof evaluate(analysis, target) === "number";
}

function buildsInBranch(analysis: Analysis, target: Node): boolean | undefined {
  if (isConditionalExpression(target)) {
    return (
      buildsInStringArg(analysis, target.whenTrue) || buildsInStringArg(analysis, target.whenFalse)
    );
  }
  if (isComma(target)) {
    return buildsInStringArg(analysis, target.right);
  }
  if (isBinaryExpression(target) && LOGICAL_BINARY_OPS.has(target.operatorToken.kind)) {
    return buildsInStringArg(analysis, target.left) || buildsInStringArg(analysis, target.right);
  }
  return undefined;
}

function buildsInStringArg(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
  const branched = buildsInBranch(analysis, target);
  if (branched !== undefined) {
    return branched;
  }
  const fact = analysis.project.facts.ofNode.get(node) ?? analysis.project.facts.ofNode.get(target);
  const isNum = fact === undefined ? isNumericNode(analysis, target) : isNumberOrOptional(fact);
  return isNum || isBuiltText(analysis, target);
}

function isStringCallBuild(analysis: Analysis, node: Node): boolean {
  const arg = stringConversionArg(analysis, node);
  return arg !== undefined && buildsInStringArg(analysis, arg);
}

/** Whether `node` formats text at runtime via template, concat, join, number format, or `String` factory. */
export function isBuiltText(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
  return (
    isTemplateExpression(target) ||
    isConcatenation(analysis, target) ||
    isJoin(analysis, target) ||
    isNumberFormat(analysis, target) ||
    isCodeFactory(analysis, target) ||
    isStringCallBuild(analysis, target)
  );
}

/** What a text is made of, in the order in which it runs. */
export function textOperands(analysis: Analysis, node: Node): readonly Node[] {
  const target = unwrap(node);
  if (evaluate(analysis, target) !== undefined) {
    return [];
  }
  if (isTemplateExpression(target)) {
    return target.templateSpans.flatMap(({ expression }) => textOperands(analysis, expression));
  }
  if (isBinaryExpression(target) && isConcatenation(analysis, target)) {
    return [target.left, target.right].flatMap((side) => textOperands(analysis, side));
  }
  const converted = stringConversionArg(analysis, target);
  if (converted !== undefined) {
    return textOperands(analysis, converted);
  }
  return isCallExpression(target) && stringFactoryMethod(analysis, target) !== undefined
    ? [...target.arguments]
    : [target];
}

/** Whether a function of the program runs in `operand`, which could log something itself. */
export function runsFunction(analysis: Analysis, operand: Node): boolean {
  return [operand, ...descendants(operand)].some(
    (node) =>
      isFunctionNode(node) ||
      ((isIdentifier(node) || isMemberNode(node)) &&
        resolveRef(analysis, node)?.kind === "function"),
  );
}

function loggedMessage(analysis: Analysis, node: Node): Node | undefined {
  const callee = isCallExpression(node) ? resolveRef(analysis, node.expression) : undefined;
  const isLog = callee?.kind === "builtin" && callee.name === "log";
  return isLog && isCallExpression(node) ? node.arguments[0] : undefined;
}

/** The parts of a message that all run before the first of them is used, if `node` logs one. */
export function heldOperands(analysis: Analysis, node: Node): readonly Node[] {
  const message = loggedMessage(analysis, node);
  if (message === undefined) {
    return [];
  }
  const operands = textOperands(analysis, message);
  const isWhole = operands.includes(unwrap(message));
  return !isWhole && operands.some((operand) => runsFunction(analysis, operand)) ? operands : [];
}

function isStringArgStep(parent: Node, current: Node): boolean {
  if (isConditionalExpression(parent)) {
    return parent.whenTrue === current || parent.whenFalse === current;
  }
  return isComma(parent) && parent.right === current;
}

function enclosingStringCall(analysis: Analysis, node: Node): Node | undefined {
  let current = outermost(node);
  while (current.parent !== undefined) {
    const { parent } = current;
    if (stringConversionArg(analysis, parent) === current) {
      return parent;
    }
    if (!isStringArgStep(parent, current)) {
      return undefined;
    }
    current = outermost(parent);
  }
  return undefined;
}

/** The text that has `node` as one of its parts. */
function enclosingText(analysis: Analysis, node: Node): Node | undefined {
  const outer = outermost(node);
  const { parent } = outer;
  if (isTemplateSpan(parent)) {
    return parent.parent;
  }
  if (isConcatenation(analysis, parent)) {
    return parent;
  }
  return enclosingStringCall(analysis, node);
}

/** What is around `node`, also if that is in an object literal such as the headers of a response. */
function consumerOf(node: Node): Node {
  let { parent } = outermost(node);
  while (isPropertyAssignment(parent)) {
    ({ parent } = outermost(parent.parent));
  }
  return parent;
}

/** Whether a response takes the text, which is copied into the buffers of its connection. */
function isSent(analysis: Analysis, node: Node): boolean {
  const consumer = consumerOf(node);
  if (!isCallExpression(consumer) && !isNewExpression(consumer)) {
    return false;
  }
  const callee = resolveRef(analysis, consumer.expression);
  return isResponse(callee?.kind === "member" ? callee.owner : callee);
}

/** Whether the text goes into a message or a piece of a response, also as a field of an event. */
function isWritten(analysis: Analysis, node: Node): boolean {
  const { project } = analysis;
  const { parent } = outermost(node);
  if (socketMethod(project, parent) === "send") {
    return true;
  }
  const isField = isPropertyAssignment(parent) && isPlainRecord(analysis, parent.parent);
  return isWrite(project, isField ? outermost(parent.parent).parent : parent);
}

/** Whether a device or the log takes the text right away, so that nothing has to keep it. */
function isConsumed(analysis: Analysis, node: Node): boolean {
  return (
    isSent(analysis, node) ||
    isWritten(analysis, node) ||
    isWrittenAsJson(analysis, node) ||
    isShown(analysis, outermost(node).parent)
  );
}

function isShown(analysis: Analysis, consumer: Node): boolean {
  if (!isCallExpression(consumer)) {
    return false;
  }
  const callee = resolveRef(analysis, consumer.expression);
  if (callee?.kind === "builtin") {
    return callee.name === "log";
  }
  const root = callee?.kind === "member" ? rootOf(callee) : undefined;
  return root?.kind === "instance" && !["Channel", "Array"].includes(root.className);
}

/** Whether `node` is a call that gives a string out of the buffer of a device. */
export function isReadLine(analysis: Analysis, node: Node): boolean {
  const callee = isCallExpression(node) ? resolveRef(analysis, node.expression) : undefined;
  return (
    callee?.kind === "member" &&
    callee.name === "readLine" &&
    callee.owner.kind === "instance" &&
    callee.owner.className === "Uart"
  );
}

/** Whether `node` is a whole text that is only known at runtime, and not a part of another. */
function isBuilt(analysis: Analysis, node: Node): boolean {
  return (
    isBuiltText(analysis, node) &&
    evaluate(analysis, node) === undefined &&
    enclosingText(analysis, node) === undefined
  );
}

/** Whether `node` builds a string that the program keeps, for which it needs memory. */
export function buildsText(analysis: Analysis, node: Node): boolean {
  return (
    isConcatenation(analysis, node, SyntaxKind.PlusEqualsToken) ||
    (isBuilt(analysis, node) && !isConsumed(analysis, node))
  );
}

/** Whether `node` builds what a file gets, for which it uses the heap if there is one. */
export function isFileText(analysis: Analysis, node: Node): boolean {
  const target = outermost(node);
  return isBuilt(analysis, node) && transferAt(analysis, target.parent)?.tx === target;
}

/** Whether `node` gets memory for a string from the heap, if the program has one. */
export function takesText(analysis: Analysis, node: Node): boolean {
  return (
    buildsText(analysis, node) ||
    isReadLine(analysis, node) ||
    isFileText(analysis, node) ||
    textDevice(analysis, node) !== undefined
  );
}

/** Without a heap, a text can only go straight to a device or to the log. */
export function checkTexts(analysis: Analysis, nodes: readonly Node[]): boolean {
  const { heap, reporter } = analysis;
  const built = heap === undefined ? nodes.filter((node) => buildsText(analysis, node)) : [];
  for (const node of built) {
    const message =
      "a string that is built at runtime and kept lives on the heap; set `memory.heap` in panio.config.ts, or log it right here";
    reporter.error(node, "DYNAMIC_ALLOC", message);
  }
  return built.length === 0;
}
