import type { BleValueType } from "@0xp/panio/hal";
import type { CallExpression } from "typescript/ast";

import { BOOL, F32, I32, STRING, U32, VOID, cIdentifier } from "../ctypes.ts";
import type { BleChar, BoundChar, Codegen, Expr, FunctionScope, ScalarType } from "../types.ts";
import { lowerAs } from "./expressions.ts";
import { lowerText } from "./text.ts";
import { fail, use } from "./values.ts";

export const CHAR_TYPES: Readonly<Record<BleValueType, ScalarType>> = {
  bool: BOOL,
  u32: U32,
  i32: I32,
  f32: F32,
  text: STRING,
};

/** The buffer behind `get()` of a text; it holds the text until the next call. */
export function textBuffer({ device, char }: BoundChar): string {
  return `text_${cIdentifier(device.name)}_${cIdentifier(char.name)}`;
}

/** Reads a characteristic. A text is copied into `buffer`, which must outlive its users. */
export function readChar(codegen: Codegen, { id, type }: BleChar, buffer: string): Expr {
  const args = type === "text" ? [id, use(codegen, buffer), `sizeof ${buffer}`] : [id];
  const code = `${use(codegen, `panio_ble_get_${type}`)}(${args.join(", ")})`;
  return { code, type: CHAR_TYPES[type] };
}

function lowerSet(scope: FunctionScope, call: CallExpression, char: BleChar): Expr {
  const { id, type, maxLength, notify } = char;
  const [value = call] = call.arguments;
  const set = (code: string): string =>
    `${use(scope.codegen, `panio_ble_set_${type}`)}(${id}, ${code}, ${notify})`;
  return type === "text"
    ? lowerText(scope, value, { flash: set, ram: set }, maxLength + 1)
    : { code: set(lowerAs(scope, value, CHAR_TYPES[type])), type: VOID };
}

/** `<ble>.chars.<name>.get()` and `.set(value)` */
export function lowerCharCall(
  scope: FunctionScope,
  call: CallExpression,
  bound: BoundChar,
  name: string,
): Expr {
  if (name === "set") {
    return lowerSet(scope, call, bound.char);
  }
  return name === "get"
    ? readChar(scope.codegen, bound.char, textBuffer(bound))
    : fail(scope, call, `\`${call.expression.getText()}\` is not a method of a characteristic`);
}
