import { type CallExpression, type Expression, isSpreadElement } from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { U16, valueType } from "../ctypes.ts";
import type { ArrayView, Expr, FunctionScope, OptionalExpr } from "../types.ts";
import { headOf, lengthOf, markChange, placeAt, rewind, ringSlot } from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import { appendItem, growCall, markAdded, storedItems, discardElements } from "./items.ts";
import { moveValue, sharedValue, statementVariable } from "./managed.ts";
import { checkLateReads, checkOperandOrder } from "./order.ts";
import { temporary } from "./values.ts";

function sequence(parts: readonly string[]): string {
  return `(${parts.filter((part) => part !== "").join(", ")})`;
}

/** An element that `push` adds as a part of an expression. */
interface PushedItem {
  readonly code: string;
  /** Evaluates the item, unless it is a constant. */
  readonly setup: string;
}

function lowerItem(scope: FunctionScope, node: Expression, { element }: ArrayView): PushedItem {
  const code = lowerAs(scope, node, element);
  if (evaluate(scope.codegen.analysis, node) !== undefined) {
    return { code, setup: "" };
  }
  const item = temporary(scope, "item", valueType(element));
  return { code: item, setup: `${item} = ${code}` };
}

/** `xs.push(...ys)`, where `ys` can be `xs` itself. */
function pushArrays(scope: FunctionScope, call: CallExpression, array: ArrayView): void {
  checkLateReads(scope, call, [...call.arguments]);
  const items = storedItems(scope, [...call.arguments], array);
  for (const item of items) {
    appendItem(scope, call, array, item);
  }
  markAdded(scope, array, items);
}

/** Evaluates all items before it looks at the length, which they can read and change. */
function pushValues(scope: FunctionScope, call: CallExpression, array: ArrayView): string {
  const nodes = [...call.arguments];
  checkOperandOrder(scope, call, nodes);
  const items = nodes.map((node) => ({ ...lowerItem(scope, node, array), node }));
  const { element: type } = array;
  const at = temporary(scope, "at", U16);
  return sequence([
    ...items.map(({ setup }) => setup),
    `${at} = ${growCall(scope, call, array, String(items.length))}`,
    ...items.map(({ node, code: value }, index) => {
      const place = placeAt(array, `${at} + ${index}`);
      return `${place} = ${sharedValue(scope.codegen, { node, type, value })}`;
    }),
    markChange(scope, array),
    lengthOf(array),
  ]);
}

export function push(scope: FunctionScope, call: CallExpression, array: ArrayView): Expr {
  if (call.arguments.some(isSpreadElement)) {
    pushArrays(scope, call, array);
    return { code: lengthOf(array), type: U16 };
  }
  const isEmpty = call.arguments.length === 0;
  return { code: isEmpty ? lengthOf(array) : pushValues(scope, call, array), type: U16 };
}

/** Takes an element out if there is one, which then belongs to `item` instead of the array. */
function remove(
  scope: FunctionScope,
  array: ArrayView,
  take: (item: string, length: string) => readonly string[],
): OptionalExpr {
  const type = valueType(array.element);
  const length = lengthOf(array);
  const item = statementVariable(scope, "item", type);
  scope.temporaries.push(`(void)${item};`);
  const steps = sequence([...take(item, length), markChange(scope, array), "true"]);
  return { isPresent: `(${length} > 0 && ${steps})`, value: { code: item, type } };
}

export function pop(scope: FunctionScope, array: ArrayView): OptionalExpr {
  const { codegen } = scope;
  return remove(scope, array, (item, length) => [
    `${length} -= 1`,
    moveValue(codegen, item, array.element, placeAt(array, length)),
  ]);
}

/** Closes the gap in front of the elements that are left. */
function closeFront(array: ArrayView, length: string): string {
  const head = headOf(array);
  const first = placeAt(array, "0");
  return head === undefined
    ? `memmove(&${first}, &${placeAt(array, "1")}, ${length} * sizeof ${first})`
    : `${head} = ${ringSlot(array, head, "1")}`;
}

export function shift(scope: FunctionScope, array: ArrayView): OptionalExpr {
  const { codegen } = scope;
  return remove(scope, array, (item, length) => [
    moveValue(codegen, item, array.element, placeAt(array, "0")),
    `${length} -= 1`,
    closeFront(array, length),
  ]);
}

/** `xs.length = 0` */
export function clear(scope: FunctionScope, array: ArrayView): void {
  const length = lengthOf(array);
  const mark = markChange(scope, array);
  const released = discardElements(scope, array, { at: "0", count: length });
  const emptied = [...released, `${length} = 0;`, ...rewind(array)];
  scope.lines.push(`if (${length} > 0) {`, ...emptied, ...(mark === "" ? [] : [`${mark};`]), "}");
}
