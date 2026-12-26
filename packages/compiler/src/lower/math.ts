import {
  type BinaryExpression,
  type CallExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
} from "typescript/ast";

import { unwrap } from "../ast.ts";
import { F32, I32, U32, intOf, isNumeric, isScalar } from "../ctypes.ts";
import type { Codegen, Expr, FunctionScope, OperandPair } from "../types.ts";
import { combineNumbers, lowerExpression, lowerOperands } from "./expressions.ts";
import { commonNumber, isWide } from "./numbers.ts";
import { checkOperandOrder } from "./order.ts";
import { INVALID, cast, fail, use } from "./values.ts";

type ExprPair = readonly [Expr, Expr];
type MathLowering = (
  scope: FunctionScope,
  node: CallExpression,
  args: readonly Expr[],
) => Expr | undefined;

function isDivision(node: Node): node is BinaryExpression {
  return isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.SlashToken;
}

function divideIntegers({ codegen }: FunctionScope, operands: OperandPair, isFloor: boolean): Expr {
  const { left, right } = operands;
  const type = commonNumber([left, right]);
  const isSigned = type.name !== "u32";
  const helper = `panio_${isFloor && isSigned ? "floor_div" : "div"}_${type.name}`;
  const code = `${use(codegen, helper)}(${cast(left, type)}, ${cast(right, type)})`;
  return { code, type };
}

/** `Math.floor(a / b)`, `Math.trunc(a / b)` and `a / b | 0` divide integers without `f32`. */
export function lowerQuotient(
  scope: FunctionScope,
  node: Node,
  helper: "panio_floor_i32" | "panio_trunc_i32",
): Expr | undefined {
  const division = unwrap(node);
  if (!isDivision(division)) {
    return undefined;
  }
  const operands = lowerOperands(scope, division);
  const { left, right } = operands;
  if (intOf(left.type) !== undefined && intOf(right.type) !== undefined) {
    return divideIntegers(scope, operands, helper === "panio_floor_i32");
  }
  const quotient = combineNumbers(scope, division, SyntaxKind.SlashToken, operands);
  return quotient === INVALID ? INVALID : round(scope, helper, quotient);
}

function round({ codegen }: FunctionScope, helper: string, value: Expr): Expr {
  return { code: `${use(codegen, helper)}(${cast(value, F32)})`, type: I32 };
}

function rounding(helper: string): MathLowering {
  return (scope, _, [value]) =>
    value === undefined || intOf(value.type) !== undefined ? value : round(scope, helper, value);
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
  return { code, type };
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
  const code = `${helper}(${cast(value, type)})`;
  return { code: type.name === "i33" ? `(int64_t)${code}` : code, type };
}

/** Functions from `<math.h>`; linking them needs `-lm`. */
function libm(fn: string): MathLowering {
  return ({ codegen }, _, args) => ({
    code: `${use(codegen, fn)}(${args.map((arg) => cast(arg, F32)).join(", ")})`,
    type: F32,
  });
}

/** The sign of an integer is one too; that of a fraction can be NaN. */
function lowerSign(
  { codegen }: FunctionScope,
  _: CallExpression,
  [value]: readonly Expr[],
): Expr | undefined {
  if (value === undefined) {
    return undefined;
  }
  const type = commonNumber([value]);
  const helper = use(codegen, `panio_sign_${type.name === "i33" ? "i64" : type.name}`);
  return { code: `${helper}(${cast(value, type)})`, type: type.name === "f32" ? F32 : I32 };
}

function lowerHypot(
  { codegen }: FunctionScope,
  _: CallExpression,
  [first, ...others]: readonly Expr[],
): Expr {
  if (first === undefined) {
    return { code: "0.0f", type: F32 };
  }
  let code = cast(first, F32);
  for (const side of others) {
    code = `${use(codegen, "hypotf")}(${code}, ${cast(side, F32)})`;
  }
  return { code: others.length === 0 ? `${use(codegen, "fabsf")}(${code})` : code, type: F32 };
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
  asin: libm("asinf"),
  acos: libm("acosf"),
  atan: libm("atanf"),
  atan2: libm("atan2f"),
  pow: libm("powf"),
  exp: libm("expf"),
  log: libm("logf"),
  log10: libm("log10f"),
  hypot: lowerHypot,
  sign: lowerSign,
  random: ({ codegen }) => ({ code: `${use(codegen, "panio_random")}()`, type: F32 }),
};

export const LIBM_FUNCTIONS = [
  "sqrtf",
  "sinf",
  "cosf",
  "tanf",
  "asinf",
  "acosf",
  "atanf",
  "atan2f",
  "powf",
  "expf",
  "logf",
  "log10f",
  "hypotf",
  "fabsf",
  "fmodf",
];

export function lowerMath(scope: FunctionScope, node: CallExpression, name: string): Expr {
  const [first] = node.arguments;
  const quotient =
    first && (name === "floor" || name === "trunc")
      ? lowerQuotient(scope, first, `panio_${name}_i32`)
      : undefined;
  return quotient ?? lowerFunction(scope, node, name);
}

function lowerFunction(scope: FunctionScope, node: CallExpression, name: string): Expr {
  checkOperandOrder(scope, node, [...node.arguments]);
  const args = node.arguments.map((argument) => lowerExpression(scope, argument));
  const lowering = Object.hasOwn(MATH, name) ? MATH[name] : undefined;
  const isValid = args.every(({ type }) => isNumeric(type));
  const result = isValid ? lowering?.(scope, node, args) : undefined;
  return result ?? fail(scope, node, `\`Math.${name}\` is not supported here`);
}
