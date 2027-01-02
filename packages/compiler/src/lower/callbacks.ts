import {
  type Block,
  type Expression,
  type Node,
  type ParameterDeclaration,
  isArrowFunction,
  isBlock,
  isIdentifier,
  isObjectBindingPattern,
} from "tsrs/ast";

import { type ArrayCall, isInlineCallback } from "../analysis/callbacks.ts";
import { resolveRef } from "../analysis/refs.ts";
import { returnedArray } from "../analysis/results.ts";
import { isWriter } from "../analysis/streams.ts";
import { returnsPromise } from "../analysis/usage.ts";
import { unwrap } from "../ast.ts";
import { headerElement, isOptional, valueType } from "../ctypes.ts";
import type {
  ArrayParam,
  CallbackResult,
  CallbackTarget,
  Expr,
  FunctionNode,
  FunctionScope,
} from "../types.ts";
import { lowerEffect } from "./assignments.ts";
import { awaitCall } from "./await.ts";
import { connectArrays, headerPointer, viewOf } from "./elements.ts";
import { lowerAs, lowerCondition } from "./expressions.ts";
import { readOnce } from "./for-of.ts";
import { unitOf } from "./functions.ts";
import { connectionArgument } from "./http.ts";
import { moveValue, ownValue, putValue } from "./managed.ts";
import { evaluatedOnce } from "./optionals.ts";
import { defineHeldName, describePointer, defineNew } from "./pointers.ts";
import { optionalTruth } from "./presence.ts";
import { isPromiseCall } from "./promises.ts";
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
function clearResult({ codegen, lines }: FunctionScope, result: CallbackResult): void {
  if (result.kind === "test") {
    lines.push(`${result.code} = false;`);
  } else if (result.kind === "value" && isOptional(result.type)) {
    const { code, type } = result;
    lines.push(`${moveValue(codegen, code, type, emptyOptional(codegen, type))};`);
  }
}

/** A value that nothing needs but its promise, if it is one. */
function lowerAwaited(scope: FunctionScope, node: Node): void {
  if (isPromiseCall(scope.codegen.analysis, node)) {
    awaitCall(scope, node);
  } else {
    lowerEffect(scope, node);
  }
}

function storeResult(scope: FunctionScope, node: Node, result: CallbackResult): void {
  if (result.kind === "none") {
    lowerEffect(scope, node);
    return;
  }
  if (result.kind === "awaited") {
    lowerAwaited(scope, unwrap(node));
    return;
  }
  if (result.kind === "test") {
    scope.lines.push(`${result.code} = ${lowerCondition(scope, node)};`);
    return;
  }
  const { code, type } = result;
  const value = lowerAs(scope, node, type);
  scope.lines.push(`${putValue(scope.codegen, code, { node, type, value })};`);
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
  if (headerElement(value.type) !== undefined) {
    defineHeldName(scope, node, value);
  } else if (isIdentifier(name)) {
    defineFromValue(scope, name, node, value);
  } else if (isObjectBindingPattern(name)) {
    const source = readOnce(scope, value);
    inRegion(scope, "statement", node, () => lowerPattern(scope, name, () => source));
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

/** Calls a function, which can also get room for the array that it builds. */
function callNamed(
  scope: FunctionScope,
  { callback, node, args }: CallbackRun,
  out?: ArrayParam,
): Expr {
  const role = { args: args.map(({ type }) => type), ...(out && { out: out.element }) };
  const unit = unitOf(scope.codegen, callback, role);
  const values = [
    ...connectionArgument(scope, node, unit),
    ...unit.params.map(({ type }, index) => coerce(scope, node, args[index] ?? INVALID, type)),
  ];
  if (out !== undefined && unit.out !== undefined) {
    connectArrays(scope, out, unit.out.array);
    values.push(out.code);
  }
  return { code: `${unit.cName}(${values.join(", ")})`, type: valueType(unit.returns) };
}

/** Lets a function build its new array in a variable of the statement. */
function callForNew(scope: FunctionScope, run: CallbackRun): Expr {
  const { callback, node, result } = run;
  const described = describePointer(scope.codegen, callback);
  const stored = result.kind === "value" ? headerElement(result.type) : undefined;
  const out = defineNew(scope, node, { ...described, ...(stored && { element: stored }) });
  scope.lines.push(`${callNamed(scope, run, out).code};`);
  return headerPointer(out);
}

/** What a named callback returns, which can be an array that it got or that the program has. */
function resultOfCall(scope: FunctionScope, run: CallbackRun): Expr {
  const { callback, args, node } = run;
  const returned = returnedArray(scope.codegen.analysis, callback);
  if (returned?.kind === "new") {
    return callForNew(scope, run);
  }
  const value = ownValue(scope, callNamed(scope, run));
  if (returned?.kind !== "existing") {
    return value;
  }
  scope.lines.push(`${value.code};`);
  if (returned.ref.kind === "arrayParam") {
    return args[callback.parameters.indexOf(returned.ref.node)] ?? INVALID;
  }
  const view = viewOf(scope, node, returned.ref);
  return view ? headerPointer(view) : INVALID;
}

function runNamed(scope: FunctionScope, run: CallbackRun): void {
  const { node, result } = run;
  const value = resultOfCall(scope, run);
  switch (result.kind) {
    case "none":
    case "awaited": {
      const isVoid = value.type.kind === "void";
      scope.lines.push(isVoid ? `${value.code};` : `(void)${group(value.code)};`);
      break;
    }
    case "test": {
      const test = optionalTruth(scope, node, evaluatedOnce(scope, value));
      scope.lines.push(`${result.code} = ${ungroup(test)};`);
      break;
    }
    default: {
      const { code, type } = result;
      const storing = { node, type, value: coerce(scope, node, value, type) };
      scope.lines.push(`${putValue(scope.codegen, code, storing)};`);
    }
  }
}

/** Runs a callback for one element: in place if it is written there, otherwise as a function. */
export function runCallback(scope: FunctionScope, run: CallbackRun): void {
  const { callback, args, result } = run;
  const { project } = scope.codegen.analysis;
  if (!isInlineCallback(project, callback)) {
    runNamed(scope, run);
    return;
  }
  inRegion(scope, "block", callback, () => {
    const parameters = [...callback.parameters].filter(({ name }) => !isWriter(project, name));
    for (const [index, parameter] of parameters.entries()) {
      defineParameter(scope, parameter, args[index] ?? INVALID);
    }
    const { body } = callback;
    if (body && isBlock(body)) {
      runBlock(scope, body, result);
    } else if (isArrowFunction(callback)) {
      storeValue(scope, callback.body, result);
    }
  });
}
