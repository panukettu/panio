import {
  type BinaryExpression,
  type CallExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
} from "typescript/ast";

import { unwrap } from "../ast.ts";
import { F32, I32, U32, intOf, isNumeric, isScalar } from "../ctypes.ts";
import type { Codegen, Expr, FunctionScope } from "../types.ts";
import { lowerExpression } from "./expressions.ts";
import { commonNumber, isWide, mayBeNegative } from "./numbers.ts";
import { cast, fail, use } from "./values.ts";

type ExprPair = readonly [Expr, Expr];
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
  const type = commonNumber([left, right]);
  const isSigned = type.name !== "u32";
  const helper = `panio_${isFloor && isSigned ? "floor_div" : "div"}_${type.name}`;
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

/** Of a `u32` and an `i32`, the smaller one is always an `i32` and the larger one a `u32`. */
function chooseMixed(codegen: Codegen, name: "min" | "max", [a, b]: ExprPair): Expr {
  const [unsigned, signed] = isScalar(a.type, "u32") ? [a, b] : [b, a];
  const helper = use(codegen, `panio_${name}_mixed`);
  const code = `${helper}(${cast(unsigned, U32)}, ${cast(signed, I32)})`;
  return { code, type: name === "min" ? I32 : U32 };
}

function chooseOf(codegen: Codegen, name: "min" | "max", pair: ExprPair): Expr {
  const type = commonNumber(pair);
  if (type.name === "i33" && !pair.some(isWide)) {
    return chooseMixed(codegen, name, pair);
  }
  const helper = use(codegen, `panio_${name}_${type.name === "i33" ? "i64" : type.name}`);
  const code = `${helper}(${pair.map((side) => cast(side, type)).join(", ")})`;
  const isPositive = name === "max" && type.name === "i33" && !pair.every(mayBeNegative);
  return isPositive ? { code: `(uint32_t)${code}`, type: U32 } : { code, type };
}

function extremum(name: "min" | "max"): MathLowering {
  return ({ codegen }, _, [first, ...rest]) => {
    let result = first;
    for (const next of rest) {
      result &&= chooseOf(codegen, name, [result, next]);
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
  const type = commonNumber([value]);
  const helper = use(scope.codegen, `panio_abs_${type.name}`);
  return { code: `${helper}(${cast(value, type)})`, type: type.name === "i33" ? U32 : type };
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
