import {
  type Block,
  type Expression,
  type Node,
  type ParameterDeclaration,
  isArrowFunction,
  isBlock,
  isIdentifier,
  isObjectBindingPattern,
} from "typescript/ast";

import { type ArrayCall, isInlineCallback } from "../analysis/callbacks.ts";
import { resolveRef } from "../analysis/refs.ts";
import { returnedArray } from "../analysis/results.ts";
import { returnsPromise } from "../analysis/usage.ts";
import { isOptional, valueType } from "../ctypes.ts";
import type {
  CallbackResult,
  CallbackTarget,
  Expr,
  FunctionNode,
  FunctionScope,
} from "../types.ts";
import { lowerEffect } from "./assignments.ts";
import { lowerAs, lowerCondition } from "./expressions.ts";
import { readOnce } from "./for-of.ts";
import { unitOf } from "./functions.ts";
import { evaluatedOnce } from "./optionals.ts";
import { optionalTruth } from "./presence.ts";
import { dropsFrom, inRegion } from "./regions.ts";
import { lowerBody } from "./statements.ts";
import {
  INVALID,
  capture,
  coerce,
  emptyOptional,
  fail,
  group,
  localName,
  ungroup,
} from "./values.ts";
import { defineFromValue, lowerPattern } from "./variables.ts";

/** One call of a callback: its arguments, and where its result goes. */
export interface CallbackRun {
  readonly callback: FunctionNode;
  /** What the call is part of, for messages. */
  readonly node: Node;
  readonly args: readonly Expr[];
  readonly result: CallbackResult;
}

/** Why a function cannot be the callback of an array method, which passes it `argumentCount` values. */
function problemWith(
  scope: FunctionScope,
  callback: FunctionNode,
  { call }: ArrayCall,
  argumentCount: number,
): string | undefined {
  const { parameters } = callback;
  if (call.arguments.length >= argumentCount) {
    return "callbacks have no `this`; they can use the variables around them";
  }
  const { analysis } = scope.codegen;
  if (returnsPromise(analysis, callback)) {
    return "array methods do not wait for `async` callbacks; use `for...of` with `await`";
  }
  if (returnedArray(analysis, callback) !== undefined) {
    return "callbacks cannot return arrays";
  }
  if (parameters.length > argumentCount) {
    return "callbacks do not get the array itself; refer to it by name";
  }
  const isPlain = [...parameters].every(
    ({ dotDotDotToken, initializer }) => dotDotDotToken === undefined && initializer === undefined,
  );
  return isPlain ? undefined : "callbacks take plain parameters without default values";
}

/** The function that an array method calls with up to `argumentCount` values. */
export function callbackOf(
  scope: FunctionScope,
  arrayCall: ArrayCall,
  argumentCount: number,
): FunctionNode | undefined {
  const { call, method } = arrayCall;
  const [argument] = call.arguments;
  const ref = argument && resolveRef(scope.codegen.analysis, argument);
  if (argument === undefined || ref?.kind !== "function") {
    fail(scope, argument ?? call, `\`${method}\` needs a function, or the name of a declared one`);
    return undefined;
  }
  const problem = problemWith(scope, ref.node, arrayCall, argumentCount);
  if (problem !== undefined) {
    fail(scope, argument, problem);
  }
  return problem === undefined ? ref.node : undefined;
}

/* ---- Results ---- */

/** What the callback returns if it ends without a value: `undefined`, which is also not true. */
function clearResult({ lines }: FunctionScope, result: CallbackResult): void {
  if (result.kind === "test") {
    lines.push(`${result.code} = false;`);
  } else if (result.kind === "value" && isOptional(result.type)) {
    lines.push(`${result.code} = ${emptyOptional(result.type)};`);
  }
}

function storeResult(scope: FunctionScope, node: Node, result: CallbackResult): void {
  if (result.kind === "none") {
    lowerEffect(scope, node);
    return;
  }
  const value =
    result.kind === "test" ? lowerCondition(scope, node) : lowerAs(scope, node, result.type);
  scope.lines.push(`${result.code} = ${value};`);
}

function storeValue(scope: FunctionScope, node: Node, result: CallbackResult): void {
  inRegion(scope, "statement", node, () => storeResult(scope, node, result));
}

/** `return` inside a callback that runs in place. */
export function returnFromCallback(
  scope: FunctionScope,
  { result, label, depth }: CallbackTarget,
  node: Expression | undefined,
): void {
  if (node !== undefined) {
    storeResult(scope, node, result);
  }
  scope.lines.push(...dropsFrom(scope, depth), `goto ${label};`);
}

/* ---- Calls ---- */

function defineParameter(scope: FunctionScope, node: ParameterDeclaration, value: Expr): void {
  const { name } = node;
  if (isIdentifier(name)) {
    defineFromValue(scope, name, node, value);
  } else if (isObjectBindingPattern(name)) {
    const source = readOnce(scope, value);
    lowerPattern(scope, name, () => source);
  } else {
    fail(scope, name, "array destructuring is not supported");
  }
}

function runBlock(scope: FunctionScope, body: Block, result: CallbackResult): void {
  const label = localName(scope, "done");
  clearResult(scope, result);
  scope.callbacks.push({ result, label, depth: scope.regions.length });
  const { setup: lines } = capture(scope, () => lowerBody(scope, body));
  scope.callbacks.pop();
  const leave = `goto ${label};`;
  const rest = lines.at(-1) === leave ? lines.slice(0, -1) : lines;
  scope.lines.push(...rest, ...(rest.includes(leave) ? [`${label}:;`] : []));
}

function runNamed(scope: FunctionScope, { callback, node, args, result }: CallbackRun): void {
  const unit = unitOf(scope.codegen, callback, { args: args.map(({ type }) => type) });
  const values = unit.params.map(({ type }, index) =>
    coerce(scope, node, args[index] ?? INVALID, type),
  );
  const value = { code: `${unit.cName}(${values.join(", ")})`, type: valueType(unit.returns) };
  if (result.kind === "none") {
    const isVoid = value.type.kind === "void";
    scope.lines.push(isVoid ? `${value.code};` : `(void)${group(value.code)};`);
    return;
  }
  const code =
    result.kind === "test"
      ? ungroup(optionalTruth(scope, node, evaluatedOnce(scope, value)))
      : coerce(scope, node, value, result.type);
  scope.lines.push(`${result.code} = ${code};`);
}

/** Runs a callback for one element: in place if it is written there, otherwise as a function. */
export function runCallback(scope: FunctionScope, run: CallbackRun): void {
  const { callback, args, result } = run;
  if (!isInlineCallback(scope.codegen.analysis.project, callback)) {
    runNamed(scope, run);
    return;
  }
  for (const [index, parameter] of [...callback.parameters].entries()) {
    defineParameter(scope, parameter, args[index] ?? INVALID);
  }
  const { body } = callback;
  if (body && isBlock(body)) {
    runBlock(scope, body, result);
  } else if (isArrowFunction(callback)) {
    storeValue(scope, callback.body, result);
  }
}
