import { SyntaxKind } from "typescript/ast";

import { BOOL, F32, I32, U32, intOf, isScalar } from "../ctypes.ts";
import type { Codegen, Expr, OperandPair, ScalarType } from "../types.ts";
import { cast, group, use } from "./values.ts";

type Lowering = (codegen: Codegen, operands: OperandPair) => Expr;

function isFloat(expr: Expr): boolean {
  return isScalar(expr.type, "f32");
}

function isUnsigned(expr: Expr): boolean {
  return isScalar(expr.type, "u32");
}

function isNarrow({ type }: Expr): boolean {
  const name = intOf(type);
  return name !== undefined && name !== "u32" && name !== "i32";
}

export function commonNumber({ left, right }: OperandPair): ScalarType {
  if (isFloat(left) || isFloat(right)) {
    return F32;
  }
  return isUnsigned(left) || isUnsigned(right) ? U32 : I32;
}

/** Signed overflow is undefined in C, so 32-bit arithmetic wraps through `uint32_t`. */
function arithmetic(operator: "+" | "-" | "*"): Lowering {
  return (_, operands) => {
    const type = commonNumber(operands);
    const { left, right } = operands;
    const canOverflow =
      type.name === "i32" && !(operator !== "*" && isNarrow(left) && isNarrow(right));
    const operand = canOverflow ? U32 : type;
    const code = `(${cast(left, operand)} ${operator} ${cast(right, operand)})`;
    return { code: canOverflow ? `(int32_t)${code}` : code, type };
  };
}

function lowerDivision(_: Codegen, { left, right }: OperandPair): Expr {
  return { code: `(${cast(left, F32)} / ${cast(right, F32)})`, type: F32 };
}

function lowerRemainder(codegen: Codegen, operands: OperandPair): Expr {
  const type = commonNumber(operands);
  const { left, right } = operands;
  const args = `${cast(left, type)}, ${cast(right, type)}`;
  if (type.name === "f32") {
    return { code: `${use(codegen, "fmodf")}(${args})`, type };
  }
  const isSafeDivisor = typeof right.constant === "number" && right.constant > 0;
  return isSafeDivisor
    ? { code: `(${cast(left, type)} % ${cast(right, type)})`, type }
    : { code: `${use(codegen, `panio_mod_${type.name}`)}(${args})`, type };
}

/** Bitwise operators work on 32-bit integers, like in JavaScript. */
export function toInt32(codegen: Codegen, expr: Expr): Expr {
  if (typeof expr.constant === "number") {
    const constant = expr.constant | 0;
    return { ...expr, type: I32, constant };
  }
  const code = isFloat(expr) ? `${use(codegen, "panio_trunc_i32")}(${expr.code})` : cast(expr, I32);
  return { code, type: I32 };
}

function bitwise(operator: "&" | "|" | "^"): Lowering {
  return (codegen, { left, right }) => {
    const a = cast(toInt32(codegen, left), I32);
    const b = cast(toInt32(codegen, right), I32);
    return { code: `(${a} ${operator} ${b})`, type: I32 };
  };
}

function shiftCount(codegen: Codegen, count: Expr): string {
  return typeof count.constant === "number"
    ? String(count.constant & 31)
    : `(${cast(toInt32(codegen, count), I32)} & 31)`;
}

function lowerShiftLeft(codegen: Codegen, { left, right }: OperandPair): Expr {
  const value = cast({ ...toInt32(codegen, left) }, U32);
  return { code: `(int32_t)(${value} << ${shiftCount(codegen, right)})`, type: I32 };
}

function lowerShiftRight(codegen: Codegen, { left, right }: OperandPair): Expr {
  const value = cast(toInt32(codegen, left), I32);
  return { code: `(${value} >> ${shiftCount(codegen, right)})`, type: I32 };
}

function lowerUnsignedShift(codegen: Codegen, { left, right }: OperandPair): Expr {
  const value = isUnsigned(left) ? left.code : `(uint32_t)${group(toInt32(codegen, left).code)}`;
  return { code: `(${value} >> ${shiftCount(codegen, right)})`, type: U32 };
}

function lowerPower(codegen: Codegen, { left, right }: OperandPair): Expr {
  return { code: `${use(codegen, "powf")}(${cast(left, F32)}, ${cast(right, F32)})`, type: F32 };
}

export const NUMBER_OPERATORS: Partial<Record<SyntaxKind, Lowering>> = {
  [SyntaxKind.PlusToken]: arithmetic("+"),
  [SyntaxKind.MinusToken]: arithmetic("-"),
  [SyntaxKind.AsteriskToken]: arithmetic("*"),
  [SyntaxKind.SlashToken]: lowerDivision,
  [SyntaxKind.PercentToken]: lowerRemainder,
  [SyntaxKind.AsteriskAsteriskToken]: lowerPower,
  [SyntaxKind.AmpersandToken]: bitwise("&"),
  [SyntaxKind.BarToken]: bitwise("|"),
  [SyntaxKind.CaretToken]: bitwise("^"),
  [SyntaxKind.LessThanLessThanToken]: lowerShiftLeft,
  [SyntaxKind.GreaterThanGreaterThanToken]: lowerShiftRight,
  [SyntaxKind.GreaterThanGreaterThanGreaterThanToken]: lowerUnsignedShift,
};

export const COMPARISONS: Partial<Record<SyntaxKind, string>> = {
  [SyntaxKind.EqualsEqualsEqualsToken]: "==",
  [SyntaxKind.EqualsEqualsToken]: "==",
  [SyntaxKind.ExclamationEqualsEqualsToken]: "!=",
  [SyntaxKind.ExclamationEqualsToken]: "!=",
  [SyntaxKind.LessThanToken]: "<",
  [SyntaxKind.LessThanEqualsToken]: "<=",
  [SyntaxKind.GreaterThanToken]: ">",
  [SyntaxKind.GreaterThanEqualsToken]: ">=",
};

function mayBeNegative({ type, constant }: Expr): boolean {
  const name = intOf(type);
  const isSigned = name === "i8" || name === "i16" || name === "i32";
  return isSigned && !(typeof constant === "number" && constant >= 0);
}

/** C would convert a negative operand to unsigned; comparing as 64-bit keeps its sign. */
export function compareNumbers(operator: string, operands: OperandPair): Expr {
  const type = commonNumber(operands);
  const { left, right } = operands;
  const isMixed = type.name === "u32" && (mayBeNegative(left) || mayBeNegative(right));
  const [a, b] = isMixed
    ? [`(int64_t)${group(left.code)}`, `(int64_t)${group(right.code)}`]
    : [cast(left, type), cast(right, type)];
  return { code: `(${a} ${operator} ${b})`, type: BOOL };
}
