import type { BinaryExpression, Node } from "typescript/ast";

import { resolveRef } from "../analysis/refs.ts";
import { containsCall } from "../ast.ts";
import { BOOL, declare, isNumeric } from "../ctypes.ts";
import type { Expr, FunctionScope, OptionalExpr } from "../types.ts";
import { compareValues } from "./expressions.ts";
import { mayBeMissing, optionalValue } from "./optionals.ts";
import { checkOperandOrder } from "./order.ts";
import { INVALID, coerce, fail, localName } from "./values.ts";

interface OptionalPair {
  readonly left: OptionalExpr;
  readonly right: OptionalExpr;
}

export function isUndefined({ codegen }: FunctionScope, node: Node): boolean {
  const ref = resolveRef(codegen.analysis, node);
  return ref?.kind === "global" && ref.name === "undefined";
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

/** A call runs even if the other side is missing, so its result is computed first. */
function comparedValue(scope: FunctionScope, node: Node, setup: string[]): OptionalExpr {
  const optional = optionalValue(scope, node);
  const { code, type, constant } = optional.value;
  const isAlwaysRun = optional.isPresent !== undefined || constant !== undefined;
  if (isAlwaysRun || optional.value === INVALID || !containsCall(node)) {
    return optional;
  }
  const name = localName(scope, "other");
  scope.temporaries.push(`${declare(type, name)};`);
  setup.push(`${name} = ${code}`);
  return { value: { code: name, type } };
}

/** A missing value equals nothing but another missing value. */
function equalityCode({ left, right }: OptionalPair, equal: string, isNegated: boolean): string {
  if (left.isPresent === undefined || right.isPresent === undefined) {
    return whenPresent(left.isPresent === undefined ? right : left, equal, isNegated);
  }
  const isMissing = `${isNegated ? "" : "!"}${right.isPresent}`;
  return `(${left.isPresent} ? ${whenPresent(right, equal, isNegated)} : ${isMissing})`;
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
  checkOperandOrder(scope, node, [node.left, node.right]);
  const setup: string[] = [];
  const pair = {
    left: comparedValue(scope, node.left, setup),
    right: comparedValue(scope, node.right, setup),
  };
  const operands = { left: pair.left.value, right: pair.right.value };
  const equal = compareValues(scope, node, operator, operands);
  const code = equalityCode(pair, equal.code, operator === "!=");
  return { ...equal, code: setup.length === 0 ? code : `(${[...setup, code].join(", ")})` };
}

/** A missing value is false, and so is a zero; a struct that exists is true. */
export function lowerOptionalCondition(scope: FunctionScope, node: Node): string {
  const optional = optionalValue(scope, node);
  const { code, type } = optional.value;
  if (type.kind === "struct") {
    return optional.isPresent ?? "true";
  }
  const isTrue = isNumeric(type) ? `(${code} != 0)` : coerce(scope, node, optional.value, BOOL);
  return whenPresent(optional, isTrue, false);
}
