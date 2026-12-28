import { VOID, resultOf } from "../ctypes.ts";
import type { MethodSpec, ParamSpec, StructRegistry, StructType } from "../types.ts";

export type Methods = Readonly<Record<string, MethodSpec>>;

type ParamTypes = Readonly<Record<string, ParamSpec["type"]>>;

export function params(types: ParamTypes): readonly ParamSpec[] {
  return Object.entries(types).map(([name, type]) => ({ name, type }));
}

export function method(
  fn: string,
  types: ParamTypes = {},
  returns: MethodSpec["returns"] = VOID,
): MethodSpec {
  return { fn, params: params(types), returns };
}

/** A method that waits for hardware and only tells whether it worked. */
export function operation(
  structs: StructRegistry,
  op: StructType,
  fn: string,
  types: ParamTypes = {},
): MethodSpec {
  return { ...method(fn, types, resultOf(structs, VOID)), op };
}
