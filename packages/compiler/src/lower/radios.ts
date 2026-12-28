import type { BleValueType } from "@0xp/panio/hal";
import type { CallExpression, Node } from "typescript/ast";

import { BOOL, F32, I32, STRING, U32, U8, VOID, arrayPointer, cIdentifier } from "../ctypes.ts";
import type {
  ArrayView,
  BleChar,
  BoundChar,
  CType,
  Codegen,
  Expr,
  FunctionScope,
  ScalarType,
} from "../types.ts";
import { restart, slotOf } from "./arrays.ts";
import { lengthOf } from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import { heapPlace, reserve } from "./items.ts";
import { heapCall } from "./managed.ts";
import { matchTypes } from "./sizes.ts";
import { lowerText } from "./text.ts";
import { sentArray, dataOf } from "./transfers.ts";
import { INVALID, fail, localName, use } from "./values.ts";

/** A characteristic whose value fits a variable. */
type ScalarValue = Exclude<BleValueType, "bytes">;

const CHAR_TYPES: Readonly<Record<ScalarValue, ScalarType>> = {
  bool: BOOL,
  u32: U32,
  i32: I32,
  f32: F32,
  text: STRING,
};

export function payloadType(type: BleValueType): CType {
  return type === "bytes" ? arrayPointer(U8) : CHAR_TYPES[type];
}

export function charName(prefix: string, { device, char }: BoundChar): string {
  return `${prefix}_${cIdentifier(device.name)}_${cIdentifier(char.name)}`;
}

/** The buffer behind `get()` of a text; it holds the text until the next call. */
export function textBuffer(bound: BoundChar): string {
  return charName("text", bound);
}

/** Reads a characteristic. A text is copied into `buffer`, which must outlive its users. */
export function readChar(
  codegen: Codegen,
  { id }: BleChar,
  type: ScalarValue,
  buffer: string,
): Expr {
  const args = type === "text" ? [id, use(codegen, buffer), `sizeof ${buffer}`] : [id];
  const code = `${use(codegen, `panio_ble_get_${type}`)}(${args.join(", ")})`;
  return { code, type: CHAR_TYPES[type] };
}

/** Bytes that a function of the HAL copies to `into` and counts. */
interface BytesRead {
  /** The `u8` array on the heap that gets them. */
  readonly array: string;
  readonly maxLength: number;
  readonly read: (into: string) => string;
  /** Names that the code around it does not use. */
  readonly names: Readonly<Record<"bytes" | "length", string>>;
}

/** The stack has room for any value, so that the heap only needs it for the one that is there. */
export function readToHeap(
  codegen: Codegen,
  node: Node,
  { array, maxLength, read, names: { bytes, length } }: BytesRead,
): readonly string[] {
  const extend = heapCall(codegen, "extend", U8, [array, length, heapPlace(codegen, node)]);
  return [
    "{",
    `uint8_t ${bytes}[${maxLength}];`,
    `uint16_t ${length} = ${read(bytes)};`,
    `(void)${extend};`,
    `if (${length} != 0) memcpy(${array}->data, ${bytes}, ${length});`,
    "}",
  ];
}

/** Reads the value into an array that is empty. */
function fillBytes(
  scope: FunctionScope,
  call: CallExpression,
  { id, maxLength }: BleChar,
  array: ArrayView,
): Expr {
  const read = (into: string): string => `panio_hal_ble_char_read(${id}, ${into}, ${maxLength})`;
  if (array.storage === "param" && array.isHeap) {
    const names = { bytes: localName(scope, "bytes"), length: localName(scope, "length") };
    const bytes = { array: array.code, maxLength, read, names };
    scope.lines.push(...readToHeap(scope.codegen, call, bytes));
    return { code: "", type: VOID };
  }
  if (array.storage === "param") {
    reserve(scope, call, array, String(maxLength));
  }
  return { code: `${lengthOf(array)} = ${read(dataOf(array))}`, type: VOID };
}

/** Copies the value into the array that the call creates. */
function getBytes(scope: FunctionScope, call: CallExpression, char: BleChar): Expr {
  const array = slotOf(scope, call);
  if (array === undefined) {
    return INVALID;
  }
  if (!matchTypes(scope.codegen, call, arrayPointer(U8), arrayPointer(array.element))) {
    return fail(scope, call, "a characteristic has bytes; declare the array as `readonly u8[]`");
  }
  restart(scope, call, array);
  return fillBytes(scope, call, char, array);
}

/** The HAL leaves out what is longer than the characteristic. */
function setBytes(scope: FunctionScope, value: Node, { id, notify }: BleChar): Expr {
  const array = sentArray(scope, value);
  if (array === undefined) {
    return INVALID;
  }
  const args = [id, dataOf(array), lengthOf(array), notify];
  return { code: `panio_hal_ble_char_write(${args.join(", ")})`, type: VOID };
}

function lowerSet(scope: FunctionScope, call: CallExpression, char: BleChar): Expr {
  const { id, type, maxLength, notify } = char;
  const [value = call] = call.arguments;
  if (type === "bytes") {
    return setBytes(scope, value, char);
  }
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
  const { char } = bound;
  if (name === "set") {
    return lowerSet(scope, call, char);
  }
  if (name !== "get") {
    return fail(
      scope,
      call,
      `\`${call.expression.getText()}\` is not a method of a characteristic`,
    );
  }
  return char.type === "bytes"
    ? getBytes(scope, call, char)
    : readChar(scope.codegen, char, char.type, textBuffer(bound));
}
