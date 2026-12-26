import {
  type AwaitExpression,
  type CallExpression,
  type Expression,
  type Node,
  isAwaitExpression,
  isCallExpression,
} from "typescript/ast";

import { arraySource } from "../analysis/arrays.ts";
import { arrayCallAt } from "../analysis/callbacks.ts";
import { resolveRef } from "../analysis/refs.ts";
import { returnedArray } from "../analysis/results.ts";
import { contains, unwrap } from "../ast.ts";
import { declare, headerOf, pointerTo } from "../ctypes.ts";
import type { Analysis, ArrayNode, ArrayParam, ArrayView, Expr, FunctionScope } from "../types.ts";
import { arrayOf, restart } from "./arrays.ts";
import { awaitCall, lowerAwait } from "./await.ts";
import { lowerCall } from "./calls.ts";
import { arrayView, lengthOf, rewind, viewOf } from "./elements.ts";
import { appendArray, markIf } from "./items.ts";
import { keepResult, setPointer } from "./pointers.ts";
import { isPromiseCall } from "./promises.ts";
import { methodArray, splice } from "./transforms.ts";
import { INVALID, fail } from "./values.ts";

/** The argument that a function gives back. */
function returnedArgument(analysis: Analysis, call: CallExpression): Node | undefined {
  const callee = resolveRef(analysis, call.expression);
  if (callee?.kind !== "function") {
    return undefined;
  }
  const returned = returnedArray(analysis, callee.node);
  return returned?.kind === "existing" && returned.ref.kind === "arrayParam"
    ? call.arguments[callee.node.parameters.indexOf(returned.ref.node)]
    : undefined;
}

/** What the argument that a function gives back stood for when the call started. */
function passedView({ codegen, views }: FunctionScope, node: Node): ArrayView | undefined {
  const call = isAwaitExpression(node) ? unwrap(node.expression) : node;
  const argument = isCallExpression(call) ? returnedArgument(codegen.analysis, call) : undefined;
  return argument && views.get(unwrap(argument));
}

/** Runs a call, and returns the array that it stands for. */
export function resultOf(scope: FunctionScope, node: Node, result: Expr): ArrayView | undefined {
  if (result === INVALID) {
    return undefined;
  }
  const { code, type } = result;
  const ref = resolveRef(scope.codegen.analysis, node);
  if (type.kind === "pointer" && ref?.kind === "arrayPointer") {
    return keepResult(scope, node, ref.node, result);
  }
  if (code !== "") {
    scope.lines.push(`${code};`);
  }
  return passedView(scope, node) ?? viewOf(scope, node, ref);
}

/** Runs a call that creates or gives back an array, and returns that array. */
export function calledArray(
  scope: FunctionScope,
  node: AwaitExpression | CallExpression,
): ArrayView | undefined {
  const { analysis } = scope.codegen;
  const ref = resolveRef(analysis, node);
  if (arraySource(ref) === undefined) {
    return viewOf(scope, node, ref);
  }
  if (isAwaitExpression(node)) {
    return resultOf(scope, node, lowerAwait(scope, node));
  }
  const method = arrayCallAt(analysis.project, node);
  return method === undefined
    ? resultOf(scope, node, lowerCall(scope, node))
    : methodArray(scope, method);
}

/** Runs the code of an array that nothing uses. */
export function lowerArrayEffect(scope: FunctionScope, node: Node): boolean {
  const { analysis } = scope.codegen;
  if (arraySource(resolveRef(analysis, node)) === undefined) {
    return false;
  }
  const method = arrayCallAt(analysis.project, node);
  const array = arrayView(scope, method?.method === "splice" ? method.receiver : node);
  if (method?.method === "splice" && array !== undefined) {
    splice(scope, { ...method, array });
  }
  return true;
}

/* ---- Results of functions ---- */

export function returnsArray({ codegen, unit }: FunctionScope): boolean {
  return unit !== undefined && returnedArray(codegen.analysis, unit.node) !== undefined;
}

/** Stores a pointer in the variable for the result, and returns what the function then returns. */
function returnPointer(
  scope: FunctionScope,
  node: Node,
  result: ArrayParam,
  array: ArrayView,
): string {
  const { temporaries, unit } = scope;
  const declared = `${declare(pointerTo(headerOf(result.element)), result.code)} = NULL;`;
  if (unit?.suspends !== true && !temporaries.includes(declared)) {
    temporaries.push(declared);
  }
  setPointer(scope, node, result, array);
  return unit?.suspends === true ? "" : result.code;
}

/**
 * Puts a new array where the caller wants it, or returns a pointer; one that exists already is known
 * to the caller.
 */
export function returnArray(scope: FunctionScope, node: Node): string {
  const target = unwrap(node);
  const array = isPromiseCall(scope.codegen.analysis, target)
    ? resultOf(scope, target, awaitCall(scope, target))
    : arrayView(scope, target);
  const { out, result } = scope.unit ?? {};
  if (array === undefined) {
    return "";
  }
  if (result !== undefined) {
    return returnPointer(scope, node, result, array);
  }
  if (out !== undefined && array !== out.array) {
    restart(scope, node, out.array);
    appendArray(scope, node, out.array, array);
  }
  return "";
}

/* ---- State ---- */

/** `program.state.xs = value`, where the value is complete before the old elements go away. */
export function replaceArray(scope: FunctionScope, value: Expression, node: ArrayNode): void {
  const ref = resolveRef(scope.codegen.analysis, value);
  if (ref?.kind !== "array" || !contains(value, ref.node)) {
    const message =
      "only a new array can replace the one of a state field; write a copy such as `[...xs]`, or set `memory.heap` in panio.config.ts";
    fail(scope, value, message);
    return;
  }
  const from = arrayView(scope, value);
  const to = arrayOf(scope, node, value);
  if (from !== undefined && to !== undefined) {
    scope.lines.push(`${lengthOf(to)} = 0;`, ...rewind(to));
    appendArray(scope, value, to, from);
    markIf(scope, to);
  }
}
