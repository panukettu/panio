import type { BinaryExpression, Node } from "tsrs/ast";

import { isPure } from "../analysis/constants.ts";
import { isUndefinedName } from "../analysis/refs.ts";
import { containsCall } from "../ast.ts";
import { BOOL, headerElement } from "../ctypes.ts";
import type { Captured, Expr, FunctionScope, OperandPair, OptionalExpr } from "../types.ts";
import { compareValues, truthOf } from "./expressions.ts";
import { mayBeMissing, optionalValue } from "./optionals.ts";
import { checkOperandOrder } from "./order.ts";
import { INVALID, capture, fail, group, temporary, zeroOf } from "./values.ts";

interface OptionalPair {
  readonly left: OptionalExpr;
  readonly right: OptionalExpr;
}

export function isUndefined({ codegen }: FunctionScope, node: Node): boolean {
  return isUndefinedName(codegen.analysis, node);
}

/** `code` where the value exists, and `missing` where it does not. */
function whenPresent({ isPresent }: OptionalExpr, code: string, missing: boolean): string {
  if (isPresent === undefined) {
    return code;
  }
  return missing ? `(!${isPresent} || ${code})` : `(${isPresent} && ${code})`;
}

function testPresence(
  scope: FunctionScope,
  node: BinaryExpression,
  operand: Node,
  isAbsence: boolean,
): Expr {
  const { isPresent, value } = optionalValue(scope, operand);
  if (isPresent === "false") {
    return { code: String(isAbsence), type: BOOL };
  }
  if (isPresent !== undefined) {
    return { code: `${isAbsence ? "!" : ""}${isPresent}`, type: BOOL };
  }
  const isKnown = value === INVALID || value.constant !== undefined || mayBeMissing(scope, operand);
  return isKnown
    ? { code: String(!isAbsence), type: BOOL }
    : fail(scope, node, "only optional values compare to `undefined`");
}

/** `x === undefined` tests the flag of an optional value; anywhere else it unwraps. */
export function lowerPresence(
  scope: FunctionScope,
  node: BinaryExpression,
  operator: string,
): Expr | undefined {
  if (isUndefined(scope, node.right)) {
    return testPresence(scope, node, node.left, operator === "==");
  }
  return isUndefined(scope, node.left)
    ? testPresence(scope, node, node.right, operator === "==")
    : undefined;
}

function discardSide(scope: FunctionScope, node: Node, { value }: OptionalExpr): void {
  if (value === INVALID || value.type.kind === "void" || value.constant !== undefined) {
    return;
  }
  if (!isPure(scope.codegen.analysis, node)) {
    scope.lines.push(`(void)${group(value.code)};`);
  }
}

function storeOther(scope: FunctionScope, { value }: OptionalExpr): OptionalExpr {
  const name = temporary(scope, "other", value.type);
  scope.lines.push(`${name} = ${value.code};`);
  return { value: { code: name, type: value.type } };
}

function materializePresent(
  scope: FunctionScope,
  optional: OptionalExpr,
  needsValue: boolean,
): OptionalExpr {
  const { isPresent, value } = optional;
  if (isPresent === "false" || value === INVALID) {
    return optional;
  }
  if (isPresent === undefined) {
    return !needsValue || value.constant !== undefined ? optional : storeOther(scope, optional);
  }
  const flag = temporary(scope, "present", BOOL);
  scope.lines.push(`${flag} = ${isPresent};`);
  if (!needsValue || value.constant !== undefined) {
    return { isPresent: flag, value };
  }
  const held = temporary(scope, "other", value.type);
  scope.lines.push(`${held} = ${flag} ? ${value.code} : ${zeroOf(scope.codegen, value.type)};`);
  return { isPresent: flag, value: { code: held, type: value.type } };
}

/** A call runs even if the other side is missing, so its result is computed first. */
function storeCallOperand(
  scope: FunctionScope,
  node: Node,
  optional: OptionalExpr,
  otherMissing: boolean,
): OptionalExpr {
  if (optional.isPresent !== undefined || optional.value === INVALID) {
    return optional;
  }
  if (otherMissing) {
    discardSide(scope, node, optional);
    return optional;
  }
  return optional.value.constant !== undefined || !containsCall(node)
    ? optional
    : storeOther(scope, optional);
}

function prepareLeft(
  scope: FunctionScope,
  node: Node,
  left: OptionalExpr,
  right: Captured<OptionalExpr>,
): OptionalExpr {
  const rightMissing = right.value.isPresent === "false";
  if (right.setup.length === 0) {
    return storeCallOperand(scope, node, left, rightMissing);
  }
  if (rightMissing && left.isPresent === undefined) {
    discardSide(scope, node, left);
    return left;
  }
  return materializePresent(scope, left, !rightMissing);
}

/** A missing value equals nothing but another missing value. */
function equalityCode({ left, right }: OptionalPair, equal: string, isNegated: boolean): string {
  if (left.isPresent === undefined || right.isPresent === undefined) {
    return whenPresent(left.isPresent === undefined ? right : left, equal, isNegated);
  }
  const isMissing = `${isNegated ? "" : "!"}${right.isPresent}`;
  return `(${left.isPresent} ? ${whenPresent(right, equal, isNegated)} : ${isMissing})`;
}

export interface OptionalComparison {
  readonly node: Node;
  readonly left: Node;
  readonly right: Node;
  readonly isNegated?: boolean;
  readonly compare: (operands: OperandPair) => Expr;
}

function missingEquality({ left, right }: OptionalPair, isNegated: boolean): string | undefined {
  if (left.isPresent !== "false" && right.isPresent !== "false") {
    return undefined;
  }
  const other = left.isPresent === "false" ? right : left;
  if (other.isPresent === "false") {
    return String(!isNegated);
  }
  if (other.isPresent === undefined) {
    return String(isNegated);
  }
  return isNegated ? other.isPresent : `!${group(other.isPresent)}`;
}

export function lowerOptionalComparison(
  scope: FunctionScope,
  { node, left, right, isNegated = false, compare }: OptionalComparison,
): Expr {
  checkOperandOrder(scope, node, [left, right]);
  const rawLeft = optionalValue(scope, left);
  const rawRight = capture(scope, () => optionalValue(scope, right));
  const leftVal = prepareLeft(scope, left, rawLeft, rawRight);
  scope.lines.push(...rawRight.setup);
  const rightVal = storeCallOperand(scope, right, rawRight.value, leftVal.isPresent === "false");
  const pair = { left: leftVal, right: rightVal };
  const missing = missingEquality(pair, isNegated);
  if (missing !== undefined) {
    return { code: missing, type: BOOL };
  }
  const equal = compare({ left: pair.left.value, right: pair.right.value });
  return equal === INVALID
    ? INVALID
    : { ...equal, code: equalityCode(pair, equal.code, isNegated) };
}

/** `a === b` where a side can be `undefined`. */
export function lowerOptionalEquality(
  scope: FunctionScope,
  node: BinaryExpression,
  operator: string,
): Expr | undefined {
  const isEquality = operator === "==" || operator === "!=";
  if (!isEquality || ![node.left, node.right].some((side) => mayBeMissing(scope, side))) {
    return undefined;
  }
  return lowerOptionalComparison(scope, {
    node,
    left: node.left,
    right: node.right,
    isNegated: operator === "!=",
    compare: (operands) => compareValues(scope, node, operator, operands),
  });
}

/** A missing value is false, and so is a zero; a struct that exists is true. */
export function optionalTruth(scope: FunctionScope, node: Node, optional: OptionalExpr): string {
  if (optional.isPresent === "false") {
    return "false";
  }
  const { type } = optional.value;
  return type.kind === "struct" || headerElement(type) !== undefined
    ? (optional.isPresent ?? "true")
    : whenPresent(optional, truthOf(scope, node, optional.value), false);
}
