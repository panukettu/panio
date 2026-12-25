import {
  type BinaryExpression,
  type CallExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
} from "typescript/ast";

import { unwrap } from "../ast.ts";
import { F32, I32, intOf, isNumeric, isScalar } from "../ctypes.ts";
import type { Expr, FunctionScope } from "../types.ts";
import { lowerExpression } from "./expressions.ts";
import { commonNumber } from "./numbers.ts";
import { cast, fail, use } from "./values.ts";

type MathLowering = (
  scope: FunctionScope,
  node: CallExpression,
  args: readonly Expr[],
) => Expr | undefined;

function divisionAt(node: Node | undefined): BinaryExpression | undefined {
  const target = node && unwrap(node);
  const isDivision =
    target !== undefined &&
    isBinaryExpression(target) &&
    target.operatorToken.kind === SyntaxKind.SlashToken;
  return isDivision ? target : undefined;
}

/** `Math.floor(a / b)`, `Math.trunc(a / b)` and `a / b | 0` divide integers without `f32`. */
export function integerDivision(
  scope: FunctionScope,
  node: Node | undefined,
  isFloor: boolean,
): Expr | undefined {
  const division = divisionAt(node);
  if (division === undefined) {
    return undefined;
  }
  const left = lowerExpression(scope, division.left);
  const right = lowerExpression(scope, division.right);
  if (intOf(left.type) === undefined || intOf(right.type) === undefined) {
    return undefined;
  }
  const type = commonNumber({ left, right });
  const helper = isFloor && type.name === "i32" ? "panio_floor_div_i32" : `panio_div_${type.name}`;
  const code = `${use(scope.codegen, helper)}(${cast(left, type)}, ${cast(right, type)})`;
  return { code, type };
}

function rounding(helper: string): MathLowering {
  return (scope, node, [value]) => {
    if (value === undefined || intOf(value.type) !== undefined) {
      return value;
    }
    const isDivisible = helper !== "panio_ceil_i32" && helper !== "panio_round_i32";
    const exact = isDivisible
      ? integerDivision(scope, node.arguments[0], helper === "panio_floor_i32")
      : undefined;
    return exact ?? { code: `${use(scope.codegen, helper)}(${cast(value, F32)})`, type: I32 };
  };
}

function extremum(name: "min" | "max"): MathLowering {
  return (scope, _, [first, ...rest]) => {
    let result = first;
    for (const next of rest) {
      const left: Expr = result ?? next;
      const type = commonNumber({ left, right: next });
      const helper = use(scope.codegen, `panio_${name}_${type.name}`);
      result = { code: `${helper}(${cast(left, type)}, ${cast(next, type)})`, type };
    }
    return result;
  };
}

function lowerAbs(
  scope: FunctionScope,
  _: CallExpression,
  [value]: readonly Expr[],
): Expr | undefined {
  if (value === undefined || isScalar(value.type, "u32")) {
    return value;
  }
  const type = isScalar(value.type, "f32") ? F32 : I32;
  const helper = use(scope.codegen, `panio_abs_${type.name}`);
  return { code: `${helper}(${cast(value, type)})`, type };
}

/** Functions from `<math.h>`; linking them needs `-lm`. */
function libm(fn: string): MathLowering {
  return ({ codegen }, _, args) => ({
    code: `${use(codegen, fn)}(${args.map((arg) => cast(arg, F32)).join(", ")})`,
    type: F32,
  });
}

const MATH: Readonly<Record<string, MathLowering>> = {
  floor: rounding("panio_floor_i32"),
  ceil: rounding("panio_ceil_i32"),
  round: rounding("panio_round_i32"),
  trunc: rounding("panio_trunc_i32"),
  min: extremum("min"),
  max: extremum("max"),
  abs: lowerAbs,
  sqrt: libm("sqrtf"),
  sin: libm("sinf"),
  cos: libm("cosf"),
  tan: libm("tanf"),
  atan2: libm("atan2f"),
  pow: libm("powf"),
};

export const LIBM_FUNCTIONS = ["sqrtf", "sinf", "cosf", "tanf", "atan2f", "powf", "fmodf"];

export function lowerMath(scope: FunctionScope, node: CallExpression, name: string): Expr {
  const args = node.arguments.map((argument) => lowerExpression(scope, argument));
  const lowering = Object.hasOwn(MATH, name) ? MATH[name] : undefined;
  const isValid = args.every(({ type }) => isNumeric(type));
  const result = isValid ? lowering?.(scope, node, args) : undefined;
  return result ?? fail(scope, node, `\`Math.${name}\` is not supported here`);
}
