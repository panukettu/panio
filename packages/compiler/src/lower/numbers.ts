import { SyntaxKind } from "typescript/ast";

import {
  BOOL,
  F32,
  I32,
  I33,
  I64,
  U32,
  WRAPPED_U32,
  intOf,
  intRange,
  isScalar,
  spell,
} from "../ctypes.ts";
import type { Codegen, Expr, OperandPair, ScalarType } from "../types.ts";
import { cast, group, intLiteral, use } from "./values.ts";

type Lowering = (codegen: Codegen, operands: OperandPair) => Expr;
type ArithmeticOperator = "+" | "-" | "*";

function isFloat(expr: Expr): boolean {
  return isScalar(expr.type, "f32");
}

function isUnsigned(expr: Expr): boolean {
  return isScalar(expr.type, "u32");
}

function isNarrow({ type }: Expr): boolean {
  const name = intOf(type);
  return name === "u8" || name === "i8" || name === "u16" || name === "i16";
}

/** Whether only an `int64_t` holds the value. */
export function isWide({ type }: Expr): boolean {
  return isScalar(type, "i33") || isScalar(type, "i64");
}

export function mayBeNegative({ type, constant }: Expr): boolean {
  if (typeof constant === "number") {
    return constant < 0;
  }
  const name = intOf(type);
  const isPositive = type.kind === "scalar" && type.isPositive === true;
  return name !== undefined && !isPositive && intRange(name)[0] < 0;
}

export function mayWrap({ type }: Expr): boolean {
  return type.kind === "scalar" && type.mayWrap === true;
}

/** The smallest type for any of `values`; no 32-bit type holds both a `u32` and `-1`. */
export function commonNumber(values: readonly Expr[]): ScalarType {
  if (values.some(isFloat)) {
    return F32;
  }
  if (values.some(({ type }) => isScalar(type, "i64"))) {
    return I64;
  }
  const hasUnsigned = values.some(isUnsigned);
  if (values.some(isWide) || (hasUnsigned && values.some(mayBeNegative))) {
    return I33;
  }
  if (!hasUnsigned) {
    return I32;
  }
  return values.some(mayWrap) ? WRAPPED_U32 : U32;
}

/** A difference with a `u32` can be negative even if neither side is. */
function resultType(operator: ArithmeticOperator, { left, right }: OperandPair): ScalarType {
  const type = commonNumber([left, right]);
  if (type.name === "u32") {
    return operator === "-" ? I33 : WRAPPED_U32;
  }
  return type.name === "i33" ? I64 : type;
}

function canOverflow(operator: ArithmeticOperator, type: ScalarType, sides: readonly Expr[]) {
  if (type.name === "i32") {
    return operator === "*" || !sides.every(isNarrow);
  }
  const isHuge = operator === "*" ? isWide : (side: Expr) => isScalar(side.type, "i64");
  return type.name === "i64" && sides.some(isHuge);
}

/** Signed overflow is undefined in C, so arithmetic that can overflow wraps through unsigned types. */
function arithmetic(operator: ArithmeticOperator): Lowering {
  return (_, operands) => {
    const { left, right } = operands;
    const type = resultType(operator, operands);
    if (!canOverflow(operator, type, [left, right])) {
      return { code: `(${cast(left, type)} ${operator} ${cast(right, type)})`, type };
    }
    const [a, b] = [left, right].map((side) =>
      type.name === "i64" ? `(uint64_t)${group(cast(side, type))}` : cast(side, U32),
    );
    return { code: `(${spell(type)})(${a} ${operator} ${b})`, type };
  };
}

function lowerDivision(_: Codegen, { left, right }: OperandPair): Expr {
  return { code: `(${cast(left, F32)} / ${cast(right, F32)})`, type: F32 };
}

function lowerRemainder(codegen: Codegen, operands: OperandPair): Expr {
  const { left, right } = operands;
  const type = commonNumber([left, right]);
  const args = `${cast(left, type)}, ${cast(right, type)}`;
  if (type.name === "f32") {
    return { code: `${use(codegen, "fmodf")}(${args})`, type };
  }
  const isSafeDivisor =
    type.name !== "i33" && typeof right.constant === "number" && right.constant > 0;
  return isSafeDivisor
    ? { code: `(${cast(left, type)} % ${cast(right, type)})`, type }
    : { code: `${use(codegen, `panio_mod_${type.name}`)}(${args})`, type };
}

/** Bitwise operators work on 32-bit integers, like in JavaScript. */
export function toInt32(codegen: Codegen, expr: Expr): Expr {
  if (typeof expr.constant === "number") {
    const constant = expr.constant | 0;
    return { code: intLiteral(constant, "i32"), type: I32, constant };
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
  const value = cast(toInt32(codegen, left), U32);
  return { code: `(int32_t)(${value} << ${shiftCount(codegen, right)})`, type: I32 };
}

/** The literals of an `i32` can be 16-bit integers in C, which no shift may exceed. */
function lowerShiftRight(codegen: Codegen, { left, right }: OperandPair): Expr {
  const value = `(int32_t)${group(toInt32(codegen, left).code)}`;
  return { code: `(${value} >> ${shiftCount(codegen, right)})`, type: I32 };
}

function lowerUnsignedShift(codegen: Codegen, { left, right }: OperandPair): Expr {
  const value = isUnsigned(left) ? cast(left, U32) : cast(toInt32(codegen, left), U32);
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

export function compareNumbers(operator: string, { left, right }: OperandPair): Expr {
  const type = commonNumber([left, right]);
  return { code: `(${cast(left, type)} ${operator} ${cast(right, type)})`, type: BOOL };
}
