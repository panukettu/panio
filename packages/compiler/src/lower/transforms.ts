import type { CallExpression, Expression, Node } from "tsrs/ast";

import { arraySource } from "../analysis/arrays.ts";
import { type ArrayCall, isInlineCallback } from "../analysis/callbacks.ts";
import { resolveRef } from "../analysis/refs.ts";
import { canBeSame } from "../analysis/resizes.ts";
import { isArrayPointer, unwrap } from "../ast.ts";
import { BOOL, I32, U16, VOID, countsUsers, declare, valueType } from "../ctypes.ts";
import type {
  ArrayView,
  CallbackResult,
  Expr,
  FunctionNode,
  FunctionScope,
  OptionalExpr,
  ScalarType,
} from "../types.ts";
import { fillElements, restart, slotOf } from "./arrays.ts";
import { type CallbackRun, callbackOf, runCallback } from "./callbacks.ts";
import { saturate } from "./calls.ts";
import { arrayView, integerIndex, isWritable, lengthOf, placeAt, pointerOf } from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import {
  type Item,
  appendArray,
  appendItem,
  countItems,
  markAdded,
  markIf,
  openGap,
  storeItem,
  storedItems,
  visitArray,
  visitItem,
  writeItems,
  discardElements,
} from "./items.ts";
import { putValue } from "./managed.ts";
import {
  type MethodCall,
  callbackArguments,
  eachElement,
  keptElement,
  methodCall,
} from "./methods.ts";
import { mayBeMissing, optionalValue } from "./optionals.ts";
import { checkLateReads } from "./order.ts";
import { isUndefined } from "./presence.ts";
import { filter, map, slice } from "./rebuild.ts";
import { placeType } from "./sizes.ts";
import { INVALID, constantExpr, fail, localName, temporary, use } from "./values.ts";

/** Emits what a method does that creates the array `out`. */
type Transform = (scope: FunctionScope, method: MethodCall, out: ArrayView) => void;

/** Emits what a method does to its own array. */
type Change = (scope: FunctionScope, method: MethodCall) => void;

/* ---- Positions ---- */

function positionOf(scope: FunctionScope, node: Node): OptionalExpr {
  const optional = mayBeMissing(scope, node) ? optionalValue(scope, node) : undefined;
  if (optional?.isPresent === "false") {
    return { isPresent: "false", value: constantExpr(scope, 0) };
  }
  return { ...optional, value: integerIndex(scope, node, optional?.value) };
}

/** Evaluates a position in an array; `undefined` is the same as a missing one. */
function lowerPosition(
  scope: FunctionScope,
  node: Node | undefined,
  missing = "0",
): string | undefined {
  if (node === undefined || isUndefined(scope, node)) {
    return undefined;
  }
  const { value: position, isPresent } = positionOf(scope, node);
  const code = position === INVALID ? "0" : saturate(scope, position, "i32");
  if (position.constant !== undefined && isPresent === undefined) {
    return code;
  }
  const from = temporary(scope, "from", I32);
  const value = isPresent === undefined ? code : `${isPresent} ? ${code} : ${missing}`;
  scope.lines.push(`${from} = ${value};`);
  return from;
}

/** The slot for a position, which counts from the end if it is negative. */
function slotAtPosition(
  scope: FunctionScope,
  array: ArrayView,
  position: string | undefined,
  missing: string,
): string {
  const slot = temporary(scope, "start", U16);
  const helper = position === undefined ? "" : use(scope.codegen, "panio_start_index");
  const code = position === undefined ? missing : `${helper}(${position}, ${lengthOf(array)})`;
  scope.lines.push(`${slot} = ${code};`);
  return slot;
}

/** The slots that `slice` and `fill` get, after the code of both positions has run. */
export function lowerRange(
  scope: FunctionScope,
  array: ArrayView,
  [first, last]: readonly Expression[],
): readonly [start: string, end: string] {
  const start = lowerPosition(scope, first);
  const end = lowerPosition(scope, last, lengthOf(array));
  return [
    slotAtPosition(scope, array, start, "0"),
    slotAtPosition(scope, array, end, lengthOf(array)),
  ];
}

/* ---- New arrays ---- */

/** A named callback gets the element itself, and can take it out of the array that holds it. */
function heldElement(
  scope: FunctionScope,
  { call, array }: MethodCall,
  callback: FunctionNode,
): (source: Expr) => Expr {
  const { analysis } = scope.codegen;
  const isNamed = !isInlineCallback(analysis.project, callback);
  return isNamed && countsUsers(analysis, array.element)
    ? keptElement(scope, call, array)
    : (source) => source;
}

/** How many elements `xs.filter(f)` finds. */
export function countMatches(scope: FunctionScope, node: CallExpression): Expr {
  const method = methodCall(scope, node);
  const callback = method && callbackOf(scope, method, 2);
  if (method === undefined || callback === undefined) {
    return INVALID;
  }
  const count = temporary(scope, "count", U16);
  const isMatch = temporary(scope, "match", BOOL);
  const held = heldElement(scope, method, callback);
  scope.lines.push(`${count} = 0;`);
  eachElement(scope, method.array, ({ index, element }) => {
    const args = callbackArguments({ index, element: held(element) });
    runCallback(scope, { callback, node, args, result: { kind: "test", code: isMatch } });
    scope.lines.push(`if (${isMatch}) ${count}++;`);
  });
  return { code: count, type: U16 };
}

/** All arguments are evaluated before the first element is copied. */
function concat(scope: FunctionScope, { call, array }: MethodCall, out: ArrayView): void {
  restart(scope, call, out);
  checkLateReads(scope, call, [...call.arguments]);
  const { analysis } = scope.codegen;
  const items: Item[] = [];
  const keep = (item: Item): unknown =>
    items.push(item.kind === "value" ? storeItem(scope, item, out) : item);
  for (const node of call.arguments) {
    const isArray = arraySource(resolveRef(analysis, node)) !== undefined;
    const visit = isArray ? visitArray : visitItem;
    visit(scope, node, out, keep);
  }
  appendArray(scope, call, out, array);
  for (const item of items) {
    appendItem(scope, call, out, item);
  }
}

const TRANSFORMS: Readonly<Record<string, Transform>> = {
  map,
  filter,
  slice,
  concat,
  splice: (scope, method, out) => {
    restart(scope, method.call, out);
    splice(scope, method, out);
  },
};

/* ---- Changes ---- */

/** Whether another name for the changed array is among the items. */
function addsItself({ codegen: { analysis } }: FunctionScope, item: Item, array: Node): boolean {
  const source = arraySource(resolveRef(analysis, item.node));
  const changed = arraySource(resolveRef(analysis, array));
  return (
    item.kind === "part" &&
    source !== undefined &&
    changed !== undefined &&
    canBeSame(analysis, source, changed)
  );
}

/** How many elements `splice` removes: without a number, all up to the end. */
function removedCount(
  scope: FunctionScope,
  array: ArrayView,
  at: string,
  count: string | undefined,
): string {
  const rest = `${lengthOf(array)} - ${at}`;
  const removed = temporary(scope, "removed", U16);
  const clamp = count === undefined ? "" : use(scope.codegen, "panio_clamp_i32");
  const code = count === undefined ? rest : `${clamp}(${count}, 0, ${rest})`;
  scope.lines.push(`${removed} = (uint16_t)(${code});`);
  return removed;
}

/** What `splice` removes, and what it adds in the same place. */
interface Replacement {
  readonly at: string;
  readonly removed: string;
  readonly items: readonly Item[];
}

function lowerReplacement(scope: FunctionScope, { call, array }: MethodCall): Replacement {
  const [start, count, ...added] = call.arguments;
  checkLateReads(scope, call, [...call.arguments]);
  const position = lowerPosition(scope, start);
  const limit = count === undefined ? undefined : (lowerPosition(scope, count) ?? "0");
  const items = storedItems(scope, added, array);
  const at = slotAtPosition(scope, array, position, "0");
  return { at, removed: removedCount(scope, array, at, limit), items };
}

/** Removes elements, which end up in `out` if the program uses them, and adds others there. */
export function splice(scope: FunctionScope, method: MethodCall, out?: ArrayView): void {
  const { call, array, receiver } = method;
  const { at, removed, items } = lowerReplacement(scope, method);
  if (items.some((item) => addsItself(scope, item, receiver))) {
    fail(scope, call, "`splice` cannot add elements of the array that it changes; copy them first");
    return;
  }
  if (out !== undefined) {
    const part = { array, start: at, count: removed, isMoved: true } as const;
    appendItem(scope, call, out, { kind: "part", node: call, part });
  } else {
    scope.lines.push(...discardElements(scope, array, { at, count: removed }));
  }
  openGap(scope, call, array, { at, removed, added: countItems(scope, items) });
  writeItems(scope, items, array, at);
  markAdded(scope, array, items, [removed]);
}

/** An item that adds the array to itself finds its elements behind those that were added. */
function movedItem(scope: FunctionScope, item: Item, method: MethodCall, added: string): Item {
  if (item.kind === "value" || !addsItself(scope, item, method.receiver)) {
    return item;
  }
  const { array } = item.part;
  const { analysis } = scope.codegen;
  const source = arraySource(resolveRef(analysis, item.node));
  const isSame =
    source !== undefined &&
    !isArrayPointer(source) &&
    source === arraySource(resolveRef(analysis, method.receiver));
  const sameHeader = `(const void *)${pointerOf(array)} == (const void *)${pointerOf(method.array)}`;
  const start = isSame ? added : `(${sameHeader} ? ${added} : 0)`;
  return { ...item, part: { ...item.part, start } };
}

export function unshift(scope: FunctionScope, method: MethodCall): Expr {
  const { call, array } = method;
  const length = { code: lengthOf(array), type: U16 };
  if (call.arguments.length === 0) {
    return length;
  }
  checkLateReads(scope, call, [...call.arguments]);
  const items = storedItems(scope, [...call.arguments], array);
  const added = countItems(scope, items);
  openGap(scope, call, array, { at: "0", removed: "0", added });
  const moved = items.map((item) => movedItem(scope, item, method, added));
  writeItems(scope, moved, array, "0");
  markAdded(scope, array, items);
  return length;
}

function fill(scope: FunctionScope, { call, array }: MethodCall): void {
  const [value = call, ...range] = call.arguments;
  const code = lowerAs(scope, value, array.element);
  const item = storeItem(scope, { kind: "value", node: value, code }, array);
  const [start, end] = lowerRange(scope, array, range);
  const filler = item.kind === "value" ? item.code : code;
  fillElements(scope, array, { node: value, isNew: false, value: filler, start, end });
  markIf(scope, array, [`${start} < ${end}`]);
}

function reverse(scope: FunctionScope, { array }: MethodCall): void {
  const [length = "", index = "", swapped = ""] = ["length", "index", "swapped"].map((name) =>
    localName(scope, name),
  );
  const first = placeAt(array, index);
  const last = placeAt(array, `${length} - 1 - ${index}`);
  scope.lines.push(
    "{",
    `uint16_t ${length} = ${lengthOf(array)};`,
    `for (uint16_t ${index} = 0; ${index} < ${length} / 2; ${index}++) {`,
    `${declare(valueType(array.element), swapped)} = ${first};`,
    `${first} = ${last};`,
    `${last} = ${swapped};`,
    "}",
  );
  markIf(scope, array, [`${length} >= 2`]);
  scope.lines.push("}");
}

/* ---- Sort ---- */

interface Comparator extends Omit<CallbackRun, "args"> {
  readonly result: Extract<CallbackResult, { readonly kind: "value" }>;
}

/** The type that holds every result of the comparator, so that none of them loses its sign. */
function comparisonType(
  { codegen, unit }: FunctionScope,
  call: CallExpression,
  compare: FunctionNode,
): ScalarType | undefined {
  const fact = codegen.analysis.project.facts.ofFunction.get(compare)?.returns ?? VOID;
  const isAnnotated = compare.type !== undefined;
  const type = placeType(codegen, { node: call, key: unit?.key ?? "", fact, isAnnotated });
  return type?.kind === "scalar" ? type : undefined;
}

/** Moves `moved` in front of all elements that the comparator puts behind it. */
function insertElement(
  scope: FunctionScope,
  array: ArrayView,
  compare: Comparator,
  { index, moved }: Readonly<Record<"index" | "moved", string>>,
): void {
  const type = valueType(array.element);
  const [at, before] = [localName(scope, "at"), localName(scope, "before")];
  scope.lines.push(
    `uint16_t ${at} = ${index};`,
    `while (${at} > 0) {`,
    `${declare(type, before)} = ${placeAt(array, `${at} - 1`)};`,
  );
  runCallback(scope, { ...compare, args: [before, moved].map((code) => ({ code, type })) });
  scope.lines.push(
    `if (!(${compare.result.code} > 0)) break;`,
    `${placeAt(array, at)} = ${before};`,
    `${at}--;`,
    "}",
    `${placeAt(array, at)} = ${moved};`,
  );
}

/** How often the comparator runs is open, but not where its result goes. */
function comparatorRun(scope: FunctionScope, method: MethodCall): Comparator | undefined {
  const { call } = method;
  if (call.arguments.length === 0) {
    fail(scope, call, "`sort` compares texts without a comparator; write `sort((a, b) => a - b)`");
    return undefined;
  }
  const callback = callbackOf(scope, method, 2);
  const type = callback && comparisonType(scope, call, callback);
  if (callback === undefined || type === undefined) {
    return undefined;
  }
  const code = temporary(scope, "order", type);
  return { callback, node: call, result: { kind: "value", code, type } };
}

/** An insertion sort keeps the order of equal elements, like JavaScript, and needs no memory. */
function sort(scope: FunctionScope, method: MethodCall): void {
  const { array } = method;
  const compare = comparatorRun(scope, method);
  if (compare === undefined) {
    return;
  }
  const [length = "", index = "", moved = ""] = ["length", "index", "moved"].map((name) =>
    localName(scope, name),
  );
  scope.lines.push(
    "{",
    `uint16_t ${length} = ${lengthOf(array)};`,
    `for (uint16_t ${index} = 1; ${index} < ${length}; ${index}++) {`,
    `${declare(valueType(array.element), moved)} = ${placeAt(array, index)};`,
  );
  insertElement(scope, array, compare, { index, moved });
  scope.lines.push("}");
  markIf(scope, array, [`${length} >= 2`]);
  scope.lines.push("}");
}

interface CopySlice {
  readonly to: string;
  readonly from: string;
  readonly count: string;
}

function lowerCopySlice(scope: FunctionScope, { call, array }: MethodCall): CopySlice {
  const [targetArg, startArg, endArg] = call.arguments;
  const targetPos = lowerPosition(scope, targetArg);
  const startPos = lowerPosition(scope, startArg);
  const endPos = lowerPosition(scope, endArg, lengthOf(array));
  const length = lengthOf(array);
  const to = slotAtPosition(scope, array, targetPos, "0");
  const from = slotAtPosition(scope, array, startPos, "0");
  const final = slotAtPosition(scope, array, endPos, length);
  const count = temporary(scope, "count", U16);
  scope.lines.push(
    `${count} = ${final} > ${from} ? (uint16_t)(${final} - ${from}) : 0;`,
    `if (${count} > (uint16_t)(${length} - ${to})) ${count} = (uint16_t)(${length} - ${to});`,
  );
  return { to, from, count };
}

function putElementAt(
  scope: FunctionScope,
  { call, array }: MethodCall,
  { to, from }: CopySlice,
  offset: string,
): string {
  const src = placeAt(array, `${from} + ${offset}`);
  const dst = placeAt(array, `${to} + ${offset}`);
  return `${putValue(scope.codegen, dst, { node: call, type: array.element, value: src })};`;
}

function copyManagedSlice(scope: FunctionScope, method: MethodCall, slice: CopySlice): void {
  const index = localName(scope, "index");
  const pos = localName(scope, "pos");
  const { from, to, count } = slice;
  scope.lines.push(
    `if (${from} < ${to}) {`,
    `for (uint16_t ${index} = ${count}; ${index} > 0; ${index}--) {`,
    `uint16_t ${pos} = (uint16_t)(${index} - 1u);`,
    putElementAt(scope, method, slice, pos),
    "}",
    "} else {",
    `for (uint16_t ${index} = 0; ${index} < ${count}; ${index}++) {`,
    putElementAt(scope, method, slice, index),
    "}",
    "}",
  );
}

function copyWithin(scope: FunctionScope, method: MethodCall): void {
  const { array } = method;
  const slice = lowerCopySlice(scope, method);
  const { to, from, count } = slice;
  scope.lines.push(`if (${count} > 0 && ${to} != ${from}) {`);
  if (countsUsers(scope.codegen.analysis, array.element)) {
    copyManagedSlice(scope, method, slice);
  } else {
    const dst = `&${placeAt(array, to)}`;
    const src = `&${placeAt(array, from)}`;
    scope.lines.push(`memmove(${dst}, ${src}, (size_t)${count} * sizeof ${placeAt(array, "0")});`);
  }
  markIf(scope, array);
  scope.lines.push("}");
}

const CHANGES: Readonly<Record<string, Change>> = { fill, reverse, sort, copyWithin };

/* ---- Calls ---- */

function transform(scope: FunctionScope, method: MethodCall): ArrayView | undefined {
  const out = slotOf(scope, method.call);
  if (out !== undefined) {
    TRANSFORMS[method.method]?.(scope, method, out);
  }
  return out;
}

/** Runs a method that gives back its own array, or a new one, and returns that array. */
export function methodArray(scope: FunctionScope, method: ArrayCall): ArrayView | undefined {
  const { call, receiver } = method;
  const array = arrayView(scope, receiver);
  const change = CHANGES[method.method];
  if (array === undefined || change === undefined) {
    return array && transform(scope, { ...method, array });
  }
  if (isWritable(scope, receiver, array)) {
    change(scope, { ...method, array });
  } else {
    fail(scope, call, `\`${unwrap(receiver).getText()}\` is \`readonly\`, so it cannot change`);
  }
  return array;
}
