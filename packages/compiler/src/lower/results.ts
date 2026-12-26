import {
  type AwaitExpression,
  type CallExpression,
  type Expression,
  type Node,
  isAwaitExpression,
} from "typescript/ast";

import { arraySource } from "../analysis/arrays.ts";
import { arrayCallAt } from "../analysis/callbacks.ts";
import { resolveRef } from "../analysis/refs.ts";
import { returnedArray } from "../analysis/results.ts";
import { contains, unwrap } from "../ast.ts";
import type { ArrayNode, ArrayView, Expr, FunctionScope } from "../types.ts";
import { arrayOf, restart } from "./arrays.ts";
import { awaitCall, lowerAwait } from "./await.ts";
import { lowerCall } from "./calls.ts";
import { arrayView, lengthOf, viewOf } from "./elements.ts";
import { appendArray, markIf } from "./items.ts";
import { isPromiseCall } from "./promises.ts";
import { methodArray, splice } from "./transforms.ts";
import { INVALID, fail } from "./values.ts";

/** Runs a call that has no value in C, and returns the array that it stands for. */
function resultOf(scope: FunctionScope, node: Node, result: Expr): ArrayView | undefined {
  if (result === INVALID) {
    return undefined;
  }
  if (result.code !== "") {
    scope.lines.push(`${result.code};`);
  }
  return viewOf(scope, node, resolveRef(scope.codegen.analysis, node));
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

/** Puts a new array where the caller wants it; one that exists already is known to the caller. */
export function returnArray(scope: FunctionScope, node: Node): void {
  const target = unwrap(node);
  const array = isPromiseCall(scope.codegen.analysis, target)
    ? resultOf(scope, target, awaitCall(scope, target))
    : arrayView(scope, target);
  const out = scope.unit?.out?.array;
  if (out !== undefined && array !== undefined && array !== out) {
    restart(scope, out);
    appendArray(scope, node, out, array);
  }
}

/* ---- State ---- */

/** `program.state.xs = value`, where the value is complete before the old elements go away. */
export function replaceArray(scope: FunctionScope, value: Expression, node: ArrayNode): void {
  const ref = resolveRef(scope.codegen.analysis, value);
  if (ref?.kind !== "array" || !contains(value, ref.node)) {
    const message =
      "only a new array can replace the one of a state field; write a copy such as `[...xs]`";
    fail(scope, value, message);
    return;
  }
  const from = arrayView(scope, value);
  const to = arrayOf(scope, node, value);
  if (from !== undefined && to !== undefined) {
    scope.lines.push(`${lengthOf(to)} = 0;`);
    appendArray(scope, value, to, from);
    markIf(scope, to);
  }
}
