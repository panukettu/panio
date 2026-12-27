import type { CallExpression, Expression, Node } from "typescript/ast";

import {
  type ArrayCall,
  COPYING_METHODS,
  IN_PLACE_METHODS,
  arrayCallAt,
} from "../analysis/callbacks.ts";
import { evaluate } from "../analysis/constants.ts";
import { BOOL, I32, U16, VOID, countsUsers, isNumeric, isScalar, valueType } from "../ctypes.ts";
import type {
  ArrayView,
  CallbackResult,
  Expr,
  FunctionNode,
  FunctionScope,
  OptionalExpr,
  ScalarType,
} from "../types.ts";
import { type CallbackRun, callbackOf, runCallback } from "./callbacks.ts";
import { saturate } from "./calls.ts";
import {
  arrayView,
  hasHeader,
  integerIndex,
  lengthOf,
  maxLength,
  readElement,
} from "./elements.ts";
import { compareValues, lowerAs, lowerExpression } from "./expressions.ts";
import { pop, push, shift } from "./growth.ts";
import { defineOwned, putValue, storeValue } from "./managed.ts";
import { placeType, widenTotal } from "./sizes.ts";
import { buildText, listPart } from "./text.ts";
import { unshift } from "./transforms.ts";
import {
  INVALID,
  coerce,
  fail,
  localName,
  matchedElement,
  temporary,
  ungroup,
  use,
  zeroOf,
} from "./values.ts";

/** An array method with the array it works on. */
export interface MethodCall extends ArrayCall {
  readonly array: ArrayView;
}

/** One round of the loop over an array. */
export interface Round {
  readonly index: string;
  readonly element: Expr;
}

type Method = (scope: FunctionScope, call: MethodCall) => Expr;

const NOT_FOUND = -1;

/* ---- Loops ---- */

/** A callback can add elements to an array on the heap, but does not get to see them. */
function fixedEnd(scope: FunctionScope, array: ArrayView): string | undefined {
  if (array.storage !== "param" || !array.isHeap) {
    return undefined;
  }
  const end = temporary(scope, "end", U16);
  scope.lines.push(`${end} = ${lengthOf(array)};`);
  return end;
}

/** Runs `body` for every element, from `start` on. */
export function eachElement(
  scope: FunctionScope,
  array: ArrayView,
  body: (round: Round) => void,
  start = "0",
): void {
  const index = localName(scope, "index");
  const end = fixedEnd(scope, array);
  const test = `${index} ${hasHeader(array) ? "<" : "!="} ${lengthOf(array)}`;
  const range = end === undefined ? test : `${index} < ${end} && ${test}`;
  scope.lines.push(`for (uint16_t ${index} = ${start}; ${range}; ${index}++) {`);
  body({ index, element: readElement(scope, array, index) });
  scope.lines.push("}");
}

export function callbackArguments({ index, element }: Round): readonly Expr[] {
  return [element, { code: index, type: U16 }];
}

/** A variable for the current element, which the callback can take out of the array. */
export function keptElement(
  scope: FunctionScope,
  node: Node,
  { element }: ArrayView,
): (source: Expr) => Expr {
  const type = valueType(element);
  const isCounted = countsUsers(scope.codegen.analysis, type);
  const code = isCounted
    ? defineOwned(scope, "statement", { name: "element", type, isCounted })
    : temporary(scope, "element", type);
  return ({ code: value }) => {
    scope.lines.push(`${putValue(scope.codegen, code, { node, type, value })};`);
    return { code, type };
  };
}

/** Calls the callback for each element until `end` holds, and then runs `found`. */
interface Search {
  readonly callback: FunctionNode;
  /** The value of the callback that ends the search. */
  readonly end: boolean;
  readonly found: (round: Round) => readonly string[];
  /** Keeps the element while the callback runs. */
  readonly keep?: (element: Expr) => Expr;
}

function search(scope: FunctionScope, { call, array }: MethodCall, options: Search): void {
  const { callback, end, found, keep } = options;
  const isMatch = temporary(scope, "match", BOOL);
  eachElement(scope, array, (round) => {
    const element = keep?.(round.element) ?? round.element;
    const args = callbackArguments({ ...round, element });
    const result: CallbackResult = { kind: "test", code: isMatch };
    runCallback(scope, { callback, node: call, args, result });
    scope.lines.push(`if (${end ? "" : "!"}${isMatch}) {`, ...found(round), "break;", "}");
  });
}

/* ---- Methods with a callback ---- */

function forEach(scope: FunctionScope, method: MethodCall): Expr {
  const callback = callbackOf(scope, method, 2);
  if (callback === undefined) {
    return INVALID;
  }
  eachElement(scope, method.array, (round) => {
    const run: Omit<CallbackRun, "args"> = {
      callback,
      node: method.call,
      result: { kind: "none" },
    };
    runCallback(scope, { ...run, args: callbackArguments(round) });
  });
  return { code: "", type: VOID };
}

/** `some` ends with the first true, `every` with the first false. */
function testElements(end: boolean): Method {
  return (scope, method) => {
    const callback = callbackOf(scope, method, 2);
    if (callback === undefined) {
      return INVALID;
    }
    const result = temporary(scope, method.method, BOOL);
    scope.lines.push(`${result} = ${!end};`);
    search(scope, method, { callback, end, found: () => [`${result} = ${end};`] });
    return { code: result, type: BOOL };
  };
}

function findIndex(scope: FunctionScope, method: MethodCall): Expr {
  const callback = callbackOf(scope, method, 2);
  if (callback === undefined) {
    return INVALID;
  }
  const result = temporary(scope, "found", I32);
  scope.lines.push(`${result} = ${NOT_FOUND};`);
  search(scope, method, { callback, end: true, found: ({ index }) => [`${result} = ${index};`] });
  return { code: result, type: I32 };
}

/** The value that `reduce` starts with, in the variable that collects the result. */
function initialResult(scope: FunctionScope, call: CallExpression): Expr {
  const [, initial] = call.arguments;
  const { codegen, unit } = scope;
  const fact = codegen.analysis.project.facts.ofNode.get(call) ?? VOID;
  const type = placeType(codegen, { node: call, key: unit?.key ?? "", fact, isAnnotated: false });
  if (initial === undefined || type === undefined || type.kind === "void") {
    const message = initial
      ? "`reduce` can only result in a number, a boolean, a string or a struct"
      : "`reduce` needs an initial value; without one, an empty array throws";
    return fail(scope, call, message);
  }
  const value = lowerAs(scope, initial, type);
  const code = storeValue(scope, "result", { node: initial, type, value });
  return { code, type };
}

function reduce(scope: FunctionScope, method: MethodCall): Expr {
  const { call, array } = method;
  const callback = callbackOf(scope, method, 3);
  const result = callback === undefined ? INVALID : initialResult(scope, call);
  if (callback === undefined || result === INVALID) {
    return INVALID;
  }
  const { code, type } = result;
  const value = { code, type: valueType(type) };
  eachElement(scope, array, (round) => {
    const args = [value, ...callbackArguments(round)];
    runCallback(scope, { callback, node: call, args, result: { kind: "value", code, type } });
  });
  widenTotal(type);
  return value;
}

/* ---- Methods that compare ---- */

/** The value to look for, evaluated once. */
function soughtValue(scope: FunctionScope, node: Expression): Expr {
  const value = lowerExpression(scope, node);
  if (value === INVALID || value.constant !== undefined) {
    return value;
  }
  const code = storeValue(scope, "sought", { node, type: value.type, value: value.code });
  return { code, type: value.type };
}

/** Where a search starts; a negative position counts from the end, after its code has run. */
function startIndex(scope: FunctionScope, array: ArrayView, node: Node | undefined): string {
  if (node === undefined) {
    return "0";
  }
  const position = integerIndex(scope, node);
  if (position === INVALID) {
    return "0";
  }
  const from = temporary(scope, "from", I32);
  const start = temporary(scope, "start", U16);
  const helper = use(scope.codegen, "panio_start_index");
  scope.lines.push(
    `${from} = ${saturate(scope, position, "i32")};`,
    `${start} = ${helper}(${from}, ${lengthOf(array)});`,
  );
  return start;
}

/** `includes` finds `NaN`, unlike `===`. */
function sameValue(scope: FunctionScope, node: Node, element: Expr, sought: Expr): string {
  return isScalar(element.type, "f32") && isNumeric(sought.type)
    ? `${use(scope.codegen, "panio_same_f32")}(${element.code}, ${coerce(scope, node, sought, element.type)})`
    : compareValues(scope, node, "==", { left: element, right: sought }).code;
}

interface Match {
  readonly type: ScalarType;
  readonly missing: string;
  readonly found: (index: string) => string;
  readonly isEqual: (scope: FunctionScope, node: Node, element: Expr, sought: Expr) => string;
}

function lookUp({ type, missing, found, isEqual }: Match): Method {
  return (scope, { array, call, method }) => {
    const [value, from] = call.arguments;
    if (value === undefined || array.element.kind === "struct") {
      const message = `\`${method}\` compares objects by identity, which the device does not have; use \`some\` or \`findIndex\``;
      return fail(scope, call, message);
    }
    const sought = soughtValue(scope, value);
    const start = startIndex(scope, array, from);
    const result = temporary(scope, "found", type);
    scope.lines.push(`${result} = ${missing};`);
    eachElement(
      scope,
      array,
      ({ index, element }) => {
        const test = isEqual(scope, value, element, sought);
        scope.lines.push(`if (${ungroup(test)}) {`, `${result} = ${found(index)};`, "break;", "}");
      },
      start,
    );
    return { code: result, type };
  };
}

/** `xs.join(separator)` for a place that keeps the result. */
const join: Method = (scope, method) => buildText(scope, method.call, [listPart(scope, method)]);

const METHODS: Readonly<Record<string, Method>> = {
  join,
  push: (scope, { call, array }) => push(scope, call, array),
  unshift: (scope, call) => unshift(scope, call),
  forEach,
  some: testElements(true),
  every: testElements(false),
  findIndex,
  reduce,
  includes: lookUp({ type: BOOL, missing: "false", found: () => "true", isEqual: sameValue }),
  indexOf: lookUp({
    type: I32,
    missing: String(NOT_FOUND),
    found: (index) => index,
    isEqual: (scope, node, left, right) => compareValues(scope, node, "==", { left, right }).code,
  }),
};

/* ---- Methods that may return nothing ---- */

function find(scope: FunctionScope, method: MethodCall): OptionalExpr {
  const callback = callbackOf(scope, method, 2);
  if (callback === undefined) {
    return { value: INVALID };
  }
  const type = valueType(method.array.element);
  const keep = keptElement(scope, method.call, method.array);
  const isFound = temporary(scope, "found", BOOL);
  const { code } = keep({ code: zeroOf(scope.codegen, type), type });
  scope.lines.push(`${isFound} = false;`);
  search(scope, method, { callback, end: true, keep, found: () => [`${isFound} = true;`] });
  scope.lines.push(`(void)${code};`);
  return { isPresent: isFound, value: matchedElement(scope, method.call, { code, type }) };
}

function headerAt(scope: FunctionScope, array: ArrayView, position: number): OptionalExpr {
  const length = lengthOf(array);
  return position < 0
    ? {
        isPresent: `(${length} >= ${-position})`,
        value: readElement(scope, array, `${length} - ${-position}`),
      }
    : {
        isPresent: `(${length} > ${position})`,
        value: readElement(scope, array, String(position)),
      };
}

function constantAt(scope: FunctionScope, array: ArrayView, position: number): OptionalExpr {
  const length = maxLength(array);
  if (position < -length || position >= length) {
    const type = valueType(array.element);
    return { isPresent: "false", value: { code: zeroOf(scope.codegen, type), type } };
  }
  return hasHeader(array)
    ? headerAt(scope, array, position)
    : { value: readElement(scope, array, String(position < 0 ? length + position : position)) };
}

/** `xs.at(i)`, where a negative index counts from the end, after its code has run. */
function at(scope: FunctionScope, { array, call }: MethodCall): OptionalExpr {
  const [argument = call] = call.arguments;
  const constant = evaluate(scope.codegen.analysis, argument);
  if (typeof constant === "number" && Number.isInteger(constant)) {
    return constantAt(scope, array, constant);
  }
  const index = integerIndex(scope, argument);
  if (index === INVALID) {
    return { value: INVALID };
  }
  const position = temporary(scope, "position", I32);
  const place = temporary(scope, "at", U16);
  const evaluated = `${position} = ${saturate(scope, index, "i32")}`;
  const code = `${use(scope.codegen, "panio_at")}(${position}, ${lengthOf(array)})`;
  return {
    isPresent: `((${evaluated}, ${place} = ${code}) != UINT16_MAX)`,
    value: readElement(scope, array, place),
  };
}

type OptionalMethod = (scope: FunctionScope, call: MethodCall) => OptionalExpr;

const OPTIONAL_METHODS: Readonly<Record<string, OptionalMethod>> = {
  at,
  find,
  pop: (scope, { array }) => pop(scope, array),
  shift: (scope, { array }) => shift(scope, array),
};

/** Whether `node` calls an array method whose result can be `undefined`. */
export function returnsOptional({ codegen }: FunctionScope, node: Node): node is CallExpression {
  const method = arrayCallAt(codegen.analysis.project, node)?.method;
  return method !== undefined && Object.hasOwn(OPTIONAL_METHODS, method);
}

/* ---- Calls ---- */

export function methodCall(scope: FunctionScope, node: CallExpression): MethodCall | undefined {
  const call = arrayCallAt(scope.codegen.analysis.project, node);
  const array = call && arrayView(scope, call.receiver);
  return call && array && { ...call, array };
}

export function outcomeOf(scope: FunctionScope, node: CallExpression): OptionalExpr {
  const call = methodCall(scope, node);
  return (call && OPTIONAL_METHODS[call.method]?.(scope, call)) ?? { value: INVALID };
}

export function lowerArrayCall(scope: FunctionScope, node: CallExpression, name: string): Expr {
  if (IN_PLACE_METHODS.has(name) || COPYING_METHODS.has(name)) {
    const message = `\`${name}\` results in a whole array, which is not a value; read its elements, call its methods, or pass it to a function`;
    return fail(scope, node, message);
  }
  const method = Object.hasOwn(METHODS, name) ? METHODS[name] : undefined;
  if (method === undefined) {
    return fail(scope, node, `\`${name}\` is not supported on arrays yet`);
  }
  const call = methodCall(scope, node);
  return call === undefined ? INVALID : method(scope, call);
}
