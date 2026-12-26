import { type CallExpression, type Expression, isSpreadElement } from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { U16, valueType } from "../ctypes.ts";
import type { ArrayView, Expr, FunctionScope, OptionalExpr } from "../types.ts";
import { lengthOf, markChange, placeAt } from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import { appendItem, growCall, markAdded, storedItems } from "./items.ts";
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
export function push(scope: FunctionScope, call: CallExpression, array: ArrayView): Expr {
  const nodes = [...call.arguments];
  const length = { code: lengthOf(array), type: U16 };
  if (nodes.some(isSpreadElement)) {
    pushArrays(scope, call, array);
    return length;
  }
  if (nodes.length === 0) {
    return length;
  }
  checkOperandOrder(scope, call, nodes);
  const items = nodes.map((node) => lowerItem(scope, node, array));
  const at = temporary(scope, "at", U16);
  const code = sequence([
    ...items.map(({ setup }) => setup),
    `${at} = ${growCall(scope, call, array, String(items.length))}`,
    ...items.map((item, index) => `${placeAt(array, `${at} + ${index}`)} = ${item.code}`),
    markChange(scope, array),
    length.code,
  ]);
  return { ...length, code };
}

/** Takes an element out if there is one; `take` removes it after it was copied to `item`. */
function remove(
  scope: FunctionScope,
  array: ArrayView,
  take: (item: string, length: string) => readonly string[],
): OptionalExpr {
  const type = valueType(array.element);
  const length = lengthOf(array);
  const item = temporary(scope, "item", type);
  scope.temporaries.push(`(void)${item};`);
  const steps = sequence([...take(item, length), markChange(scope, array), "true"]);
  return { isPresent: `(${length} > 0 && ${steps})`, value: { code: item, type } };
}

export function pop(scope: FunctionScope, array: ArrayView): OptionalExpr {
  return remove(scope, array, (item, length) => [
    `${length} -= 1`,
    `${item} = ${placeAt(array, length)}`,
  ]);
}

export function shift(scope: FunctionScope, array: ArrayView): OptionalExpr {
  const first = placeAt(array, "0");
  return remove(scope, array, (item, length) => [
    `${item} = ${first}`,
    `${length} -= 1`,
    `memmove(&${first}, &${placeAt(array, "1")}, ${length} * sizeof ${first})`,
  ]);
}

/** `xs.length = 0` */
export function clear(scope: FunctionScope, array: ArrayView): void {
  const length = lengthOf(array);
  const mark = markChange(scope, array);
  const change = [`${length} = 0;`, ...(mark === "" ? [] : [`${mark};`])];
  scope.lines.push(`if (${length} > 0) {`, ...change, "}");
}
