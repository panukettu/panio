import { arraySource } from "../analysis/arrays.ts";
import { resolveRef } from "../analysis/refs.ts";
import { isReplacedAfter } from "../analysis/reuse.ts";
import { isArrayPointer } from "../ast.ts";
import { BOOL, U16, countsUsers, typeName } from "../ctypes.ts";
import type { ArrayView, CallbackResult, FunctionScope } from "../types.ts";
import { fillElements, restart } from "./arrays.ts";
import { callbackOf, runCallback } from "./callbacks.ts";
import { isWritable, lengthOf, placeAt, readElement } from "./elements.ts";
import { type Item, appendItem, discardElements, markIf, openGap, reserve } from "./items.ts";
import { releaseValue } from "./managed.ts";
import { type MethodCall, callbackArguments, eachElement, keptElement } from "./methods.ts";
import { pointerView, setPointer } from "./pointers.ts";
import { lowerRange } from "./transforms.ts";
import { coerce, holdsPointer, matchedElement, temporary, zeroOf } from "./values.ts";

/* ---- Conditions ---- */

const OPPOSITES: Readonly<Record<string, string>> = { true: "false", false: "true" };

function negated(test: string): string {
  return OPPOSITES[test] ?? `!${test}`;
}

/** Emits code that depends on a condition, which can be known already. */
function when(scope: FunctionScope, test: string, lower: () => void): void {
  if (test === "false") {
    return;
  }
  if (test === "true") {
    lower();
    return;
  }
  scope.lines.push(`if (${test}) {`);
  lower();
  scope.lines.push("}");
}

/* ---- The array for the result ---- */

function isOnHeap(view: ArrayView): boolean {
  return view.storage === "param" && view.isHeap;
}

/** Whether the method makes a new array for the name that its own one has, which can then change. */
function isReplaced(scope: FunctionScope, method: MethodCall, out: ArrayView): boolean {
  const { analysis } = scope.codegen;
  const { array, receiver } = method;
  const name = arraySource(resolveRef(analysis, receiver));
  if (name === undefined || !isArrayPointer(name) || ![array, out].every(isOnHeap)) {
    return false;
  }
  return (
    typeName(array.element) === typeName(out.element) &&
    isWritable(scope, receiver, array) &&
    isReplacedAfter(analysis, method, name) &&
    pointerView(scope, receiver, name)?.code === array.code
  );
}

/**
 * Lets the array of the method also be its result if nothing else uses it, and otherwise starts a new
 * one. Returns the condition for the first case.
 */
function startResult(scope: FunctionScope, method: MethodCall, out: ArrayView): string {
  const { call, array } = method;
  if (array.code === out.code) {
    return "true";
  }
  if (out.storage !== "param" || !isReplaced(scope, method, out)) {
    restart(scope, call, out);
    return "false";
  }
  const isUnique = temporary(scope, "unique", BOOL);
  const { code } = array;
  scope.lines.push(
    `${isUnique} = (${code}->flags & PANIO_ARR_HEAP) != 0 && panio_heap_rc(${code}) == 1;`,
  );
  when(scope, isUnique, () => setPointer(scope, call, out, array));
  when(scope, negated(isUnique), () => restart(scope, call, out));
  return isUnique;
}

/** Tells the watchers of an array that it changed; one without a name has none. */
function markReused(scope: FunctionScope, array: ArrayView, isReused: string): void {
  if (OPPOSITES[isReused] === undefined) {
    markIf(scope, array, [isReused]);
  }
}

/* ---- map ---- */

/** The callback can take elements out of an array on the heap, for which the new one has zeros. */
function clearMissing(scope: FunctionScope, { array, call }: MethodCall, out: ArrayView): void {
  const isShrinking = array.storage === "param" && array.isHeap;
  if (!isShrinking && !countsUsers(scope.codegen.analysis, out.element)) {
    return;
  }
  const length = lengthOf(out);
  if (holdsPointer(out.element)) {
    const value = zeroOf(scope.codegen, out.element);
    fillElements(scope, out, { node: call, isNew: true, value, start: "0", end: length });
  } else {
    const first = placeAt(out, "0");
    scope.lines.push(`if (${length} > 0) memset(&${first}, 0, ${length} * sizeof ${first});`);
  }
}

/** A new array has all its slots from the start, but no code can see it yet. */
export function map(scope: FunctionScope, method: MethodCall, out: ArrayView): void {
  const { call, array } = method;
  const { element: type } = out;
  const callback = callbackOf(scope, method, 2);
  if (callback === undefined) {
    return;
  }
  const isReused = startResult(scope, method, out);
  when(scope, negated(isReused), () => {
    reserve(scope, call, out, lengthOf(array));
    clearMissing(scope, method, out);
  });
  eachElement(scope, array, (round) => {
    const result: CallbackResult = { kind: "value", code: placeAt(out, round.index), type };
    runCallback(scope, { callback, node: call, args: callbackArguments(round), result });
  });
  markReused(scope, array, isReused);
}

/* ---- filter ---- */

/** Elements that a filter moves to the front of their own array. */
interface Kept {
  readonly array: ArrayView;
  readonly index: string;
  /** How many there are so far. */
  readonly count: string;
}

function moveKept({ lines }: FunctionScope, { array, index, count }: Kept): void {
  lines.push(
    `if (${count} < ${index}) ${placeAt(array, count)} = ${placeAt(array, index)};`,
    `${count}++;`,
  );
}

/** Gives back what an element holds that the filter leaves out. */
function dropOther(scope: FunctionScope, array: ArrayView, index: string, isMatch: string): void {
  const released = releaseValue(scope.codegen, array.element, placeAt(array, index));
  scope.lines.push(`if (!${isMatch}) ${released};`);
}

/** Keeps the element while the callback runs, which can change it in the array. */
export function filter(scope: FunctionScope, method: MethodCall, out: ArrayView): void {
  const { call, array } = method;
  const callback = callbackOf(scope, method, 2);
  if (callback === undefined) {
    return;
  }
  const isReused = startResult(scope, method, out);
  const isMatch = temporary(scope, "match", BOOL);
  const count = isReused === "false" ? "0" : temporary(scope, "kept", U16);
  scope.lines.push(...(isReused === "false" ? [] : [`${count} = 0;`]));
  const kept = keptElement(scope, call, array);
  eachElement(scope, array, ({ index, element: source }) => {
    const element = kept(source);
    const args = callbackArguments({ index, element });
    runCallback(scope, { callback, node: call, args, result: { kind: "test", code: isMatch } });
    const code = coerce(scope, call, matchedElement(scope, call, element), out.element);
    const item: Item = { kind: "value", node: call, code };
    when(scope, isMatch, () => {
      when(scope, isReused, () => moveKept(scope, { array, index, count }));
      when(scope, negated(isReused), () => appendItem(scope, call, out, item));
    });
    if (countsUsers(scope.codegen.analysis, array.element)) {
      when(scope, isReused, () => dropOther(scope, array, index, isMatch));
    }
  });
  when(scope, isReused, () => scope.lines.push(`${lengthOf(array)} = ${count};`));
  markReused(scope, array, isReused);
}

/* ---- slice ---- */

/** Drops all elements of an array but those from `start` to `end`, which move to its front. */
function keepRange(
  scope: FunctionScope,
  { call, array }: MethodCall,
  [start, end]: readonly [start: string, end: string],
): void {
  const length = lengthOf(array);
  scope.lines.push(
    `if (${start} >= ${end}) ${start} = ${end} = 0;`,
    ...discardElements(scope, array, { at: end, count: `${length} - ${end}` }),
    ...discardElements(scope, array, { at: "0", count: start }),
    `${length} = ${end};`,
  );
  openGap(scope, call, array, { at: "0", removed: start, added: "0" });
}

export function slice(scope: FunctionScope, method: MethodCall, out: ArrayView): void {
  const { call, array } = method;
  const [start, end] = lowerRange(scope, array, [...call.arguments]);
  const isReused = startResult(scope, method, out);
  when(scope, isReused, () => {
    coerce(scope, call, readElement(scope, array, "0"), out.element);
    keepRange(scope, method, [start, end]);
  });
  when(scope, negated(isReused), () => {
    const part = { array, start, count: `${end} - ${start}` };
    when(scope, `${start} < ${end}`, () =>
      appendItem(scope, call, out, { kind: "part", node: call, part }),
    );
  });
  markReused(scope, array, isReused);
}
