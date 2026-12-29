import {
  type Node,
  SyntaxKind,
  isBinaryExpression,
  isCallExpression,
  isIdentifier,
  isNewExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isTemplateExpression,
  isTemplateSpan,
} from "typescript/ast";

import { descendants, isFunctionNode, outermost, unwrap } from "../ast.ts";
import { isScalar, isString } from "../ctypes.ts";
import type { Analysis, TypeFact } from "../types.ts";
import { arrayCallAt } from "./callbacks.ts";
import { evaluate } from "./constants.ts";
import { isWrittenAsJson } from "./json.ts";
import { isResponse, resolveRef, rootOf } from "./refs.ts";
import { socketMethod } from "./sockets.ts";
import { isPlainRecord, isWrite } from "./streams.ts";
import { textDevice, transferAt } from "./transfers.ts";

export function isText(fact: TypeFact | undefined): boolean {
  return fact !== undefined && (isString(fact) || isScalar(fact, "symbol"));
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

/** What a text is made of, in the order in which it runs. */
export function textOperands(analysis: Analysis, node: Node): readonly Node[] {
  const target = unwrap(node);
  if (evaluate(analysis, target) !== undefined) {
    return [];
  }
  if (isTemplateExpression(target)) {
    return target.templateSpans.flatMap(({ expression }) => textOperands(analysis, expression));
  }
  return isBinaryExpression(target) && isConcatenation(analysis, target)
    ? [target.left, target.right].flatMap((side) => textOperands(analysis, side))
    : [target];
}

/** Whether a function of the program runs in `operand`, which could log something itself. */
export function runsFunction(analysis: Analysis, operand: Node): boolean {
  return [operand, ...descendants(operand)].some(
    (node) =>
      isFunctionNode(node) ||
      ((isIdentifier(node) || isPropertyAccessExpression(node)) &&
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

/** The text that has `node` as one of its parts. */
function enclosingText(analysis: Analysis, node: Node): Node | undefined {
  const { parent } = outermost(node);
  if (isTemplateSpan(parent)) {
    return parent.parent;
  }
  return isConcatenation(analysis, parent) ? parent : undefined;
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
function isWritten({ project }: Analysis, node: Node): boolean {
  const { parent } = outermost(node);
  if (socketMethod(project, parent) === "send") {
    return true;
  }
  const isField = isPropertyAssignment(parent) && isPlainRecord(parent.parent);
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
    (isTemplateExpression(node) || isConcatenation(analysis, node) || isJoin(analysis, node)) &&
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
