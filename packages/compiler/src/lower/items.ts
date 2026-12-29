import {
  type Expression,
  type Node,
  isArrayLiteralExpression,
  isSpreadElement,
} from "typescript/ast";

import { isInlined } from "../analysis/arrays.ts";
import { evaluate } from "../analysis/constants.ts";
import { unwrap } from "../ast.ts";
import { U16, U32, countsUsers, valueType } from "../ctypes.ts";
import { positionOf } from "../reporter.ts";
import type { ArrayView, Codegen, FunctionScope } from "../types.ts";
import { namedText } from "./arrays.ts";
import {
  arrayView,
  capacityOf,
  headOf,
  lengthOf,
  markChange,
  placeAt,
  readElement,
  pointerOf,
} from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import { heapCall, releaseValue, sharedValue, storeValue } from "./managed.ts";
import { coerce, localName, temporary, use } from "./values.ts";

/** Elements of an array that are copied together. */
export interface Part {
  /** Whether the elements leave their array, together with what they hold. */
  readonly isMoved?: true;
  readonly array: ArrayView;
  readonly start: string;
  readonly count: string;
}

/** What an expression adds to an array: a value, or the elements of another array. */
export type Item =
  | { readonly kind: "value"; readonly node: Node; readonly code: string }
  | { readonly kind: "part"; readonly node: Node; readonly part: Part };

/* ---- Room ---- */

/** Where `node` is in the source, as arguments for the function that reports a missing slot. */
function sourcePlace(codegen: Codegen, node: Node, lastLine = Infinity): string {
  const { file, line } = positionOf(codegen.analysis.project.root, node);
  return `${namedText(codegen, file, node)}, ${Math.min(line, lastLine)}`;
}

/** The same for the allocator, which keeps lines in 16 bits. */
export function heapPlace(codegen: Codegen, node: Node): string {
  return sourcePlace(codegen, node, 65_535);
}

/** Reserves the slots that `node` fills, or resets the device if there are none left. */
export function growCall(
  scope: FunctionScope,
  node: Node,
  array: ArrayView,
  count: string,
): string {
  const { codegen } = scope;
  if (array.storage === "param" && array.isHeap) {
    const args = [array.code, count, heapPlace(codegen, node)];
    return heapCall(codegen, "extend", array.element, args);
  }
  const grow = use(codegen, "panio_arr_grow");
  const place = sourcePlace(codegen, node);
  return `${grow}(&${lengthOf(array)}, ${capacityOf(array)}, ${count}, ${place})`;
}

export function reserve(scope: FunctionScope, node: Node, array: ArrayView, count: string): void {
  scope.lines.push(`(void)${growCall(scope, node, array, count)};`);
}

/** Slots in an array that get other elements, and maybe another number of them. */
export interface Gap {
  readonly at: string;
  readonly removed: string;
  readonly added: string;
}

/** Moves the elements behind the gap, so that it has room for those that are added. */
export function openGap(
  scope: FunctionScope,
  node: Node,
  array: ArrayView,
  { at, removed, added }: Gap,
): void {
  const { codegen, lines } = scope;
  if (array.storage === "param" && array.isHeap) {
    const args = [array.code, at, removed, added, heapPlace(codegen, node)];
    lines.push(`${heapCall(codegen, "gap", array.element, args)};`);
    return;
  }
  const length = lengthOf(array);
  const kept = `${length} - ${removed}`;
  if (added !== "0") {
    const isFull = `${added} > (uint32_t)(${capacityOf(array)} - (${kept}))`;
    lines.push(`if (${isFull}) ${use(codegen, "panio_fault")}(${sourcePlace(codegen, node)});`);
  }
  const [to, from] = [added, removed].map((count) => `&${placeAt(array, `${at} + ${count}`)}`);
  lines.push(
    `memmove(${to}, ${from}, (size_t)(${kept} - ${at}) * sizeof ${placeAt(array, "0")});`,
    `${length} = (uint16_t)(${kept} + ${added});`,
  );
}

/** Gives back what elements hold that nothing gets. */
export function discardElements(
  scope: FunctionScope,
  array: ArrayView,
  { at, count }: Readonly<Record<"at" | "count", string>>,
): readonly string[] {
  const { codegen } = scope;
  if (!countsUsers(codegen.analysis, array.element)) {
    return [];
  }
  if (headOf(array) === undefined) {
    return [`${heapCall(codegen, "discard", array.element, [pointerOf(array), at, count])};`];
  }
  const index = localName(scope, "index");
  const place = placeAt(array, `${at} + ${index}`);
  return [
    `for (uint16_t ${index} = 0; ${index} < ${count}; ${index}++) {`,
    `${releaseValue(codegen, array.element, place)};`,
    "}",
  ];
}

/* ---- Items ---- */

/** Visits what the elements of `node` add, each before the next one is evaluated. */
export function visitArray(
  scope: FunctionScope,
  node: Expression,
  target: ArrayView,
  visit: (item: Item) => void,
): void {
  const literal = unwrap(node);
  if (isArrayLiteralExpression(literal) && isInlined(scope.codegen.analysis, literal)) {
    for (const element of literal.elements) {
      visitItem(scope, element, target, visit);
    }
    return;
  }
  const array = arrayView(scope, node);
  if (array !== undefined) {
    visit({ kind: "part", node, part: { array, start: "0", count: lengthOf(array) } });
  }
}

export function visitItem(
  scope: FunctionScope,
  node: Expression,
  target: ArrayView,
  visit: (item: Item) => void,
): void {
  if (isSpreadElement(node)) {
    visitArray(scope, node.expression, target, visit);
  } else {
    visit({ kind: "value", node, code: lowerAs(scope, node, target.element) });
  }
}

const CONSTANT = /^\d+$/u;

/** Keeps what an item adds, so that later expressions cannot change it. */
export function storeItem(scope: FunctionScope, item: Item, { element }: ArrayView): Item {
  if (item.kind === "value") {
    if (evaluate(scope.codegen.analysis, item.node) !== undefined) {
      return item;
    }
    const code = storeValue(scope, "item", {
      node: item.node,
      type: valueType(element),
      value: item.code,
    });
    return { ...item, code };
  }
  if (CONSTANT.test(item.part.count)) {
    return item;
  }
  const count = temporary(scope, "count", U16);
  scope.lines.push(`${count} = ${item.part.count};`);
  return { ...item, part: { ...item.part, count } };
}

export function storedItems(
  scope: FunctionScope,
  nodes: readonly Expression[],
  target: ArrayView,
): readonly Item[] {
  const items: Item[] = [];
  for (const node of nodes) {
    visitItem(scope, node, target, (item) => items.push(storeItem(scope, item, target)));
  }
  return items;
}

/** How many elements the items add: a constant, or a variable that no sum can overflow. */
export function countItems(scope: FunctionScope, items: readonly Item[]): string {
  const counts = items.flatMap((item) => (item.kind === "part" ? [item.part.count] : []));
  const values = items.length - counts.length;
  if (counts.length === 0) {
    return String(values);
  }
  const added = temporary(scope, "added", U32);
  scope.lines.push(`${added} = ${[`UINT32_C(${values})`, ...counts].join(" + ")};`);
  return added;
}

/* ---- Watchers ---- */

/** Tells the watchers of an array that it changed, if one of the tests holds; always without any. */
export function markIf(
  scope: FunctionScope,
  array: ArrayView,
  tests: readonly string[] = [],
): void {
  const mark = markChange(scope, array);
  if (mark !== "") {
    scope.lines.push(`${tests.length === 0 ? "" : `if (${tests.join(" || ")}) `}${mark};`);
  }
}

/** Marks a change by something that adds or removes elements, if there were any. */
export function markAdded(
  scope: FunctionScope,
  array: ArrayView,
  items: readonly Item[],
  removed: readonly string[] = [],
): void {
  const counts = items.map((item) => (item.kind === "part" ? item.part.count : "1"));
  const amounts = [...counts, ...removed].filter((amount) => amount !== "0");
  const isCertain = amounts.some((amount) => CONSTANT.test(amount));
  if (amounts.length > 0) {
    markIf(scope, array, isCertain ? [] : amounts.map((amount) => `${amount} > 0`));
  }
}

/* ---- Copies ---- */

/** Writes the elements from the variable `at` on, which ends up behind them. */
function copyPart(
  scope: FunctionScope,
  { node, part }: Extract<Item, { readonly kind: "part" }>,
  target: ArrayView,
  at: string,
): void {
  const { array, start, count } = part;
  const index = localName(scope, "index");
  const element = readElement(scope, array, start === "0" ? index : `${start} + ${index}`);
  const { element: type } = target;
  const value = coerce(scope, node, element, type);
  const kept = part.isMoved ? value : sharedValue(scope.codegen, { node, type, value });
  scope.lines.push(
    `for (uint16_t ${index} = 0; ${index} ${CONSTANT.test(count) ? "!=" : "<"} ${count}; ${index}++) {`,
    `${placeAt(target, `${at}++`)} = ${kept};`,
    "}",
  );
}

/** The value of an item for a slot that holds nothing yet. */
function keptItem(
  { codegen }: FunctionScope,
  { node, code }: Extract<Item, { readonly kind: "value" }>,
  { element: type }: ArrayView,
): string {
  return sharedValue(codegen, { node, type, value: code });
}

/** Writes items into slots that hold nothing yet. */
export function writeItems(
  scope: FunctionScope,
  items: readonly Item[],
  target: ArrayView,
  start: string,
): void {
  if (items.length === 0) {
    return;
  }
  const at = localName(scope, "at");
  scope.lines.push("{", `uint16_t ${at} = ${start};`);
  for (const item of items) {
    if (item.kind === "value") {
      scope.lines.push(`${placeAt(target, `${at}++`)} = ${keptItem(scope, item, target)};`);
    } else {
      copyPart(scope, item, target, at);
    }
  }
  scope.lines.push(`(void)${at};`, "}");
}

/** Adds an item at the end, after a check that there is room for it, which can move the elements. */
export function appendItem(scope: FunctionScope, node: Node, target: ArrayView, item: Item): void {
  const count = item.kind === "value" ? "1" : item.part.count;
  const slot = growCall(scope, node, target, count);
  if (item.kind === "part") {
    writeItems(scope, [item], target, slot);
    return;
  }
  const value = keptItem(scope, item, target);
  if (target.storage === "param" && target.isHeap) {
    const at = temporary(scope, "at", U16);
    scope.lines.push(`${at} = ${slot};`, `${placeAt(target, at)} = ${value};`);
  } else {
    scope.lines.push(`${placeAt(target, slot)} = ${value};`);
  }
}

/** Copies all elements of an array to the end of another one. */
export function appendArray(
  scope: FunctionScope,
  node: Node,
  target: ArrayView,
  array: ArrayView,
): void {
  const part = { array, start: "0", count: lengthOf(array) };
  appendItem(scope, node, target, { kind: "part", node, part });
}
