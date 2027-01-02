import {
  type CallExpression,
  type ConditionalExpression,
  type Node,
  type ObjectLiteralExpression,
  isArrayLiteralExpression,
  isConditionalExpression,
  isObjectLiteralExpression,
  isSpreadAssignment,
  isVoidExpression,
} from "tsrs/ast";

import { arraySource } from "../analysis/arrays.ts";
import { evaluate, isPure } from "../analysis/constants.ts";
import { entryOf, resolveRef } from "../analysis/refs.ts";
import { filledArray, isComma, unwrap, unwrapSyntax } from "../ast.ts";
import {
  BOOL,
  F32,
  I32,
  I64,
  U8,
  headerElement,
  isNumeric,
  isScalar,
  isString,
} from "../ctypes.ts";
import type { Analysis, CType, Codegen, Expr, FunctionScope, OperandPair } from "../types.ts";
import { lowerEffect } from "./assignments.ts";
import { arrayView } from "./elements.ts";
import { compareValues, lowerCondition, lowerExpression } from "./expressions.ts";
import { commonNumber, compareNumbers } from "./numbers.ts";
import { mayBeMissing, optionalValue } from "./optionals.ts";
import { checkOperandOrder } from "./order.ts";
import { isUndefined, lowerOptionalComparison } from "./presence.ts";
import { INVALID, capture, cast, chooseCode, constantExpr, fail, group, use } from "./values.ts";

interface PredicateSpec {
  readonly name: string;
  readonly floatHelper: string;
  readonly intResult: boolean;
  readonly i64Helper?: string;
  readonly missingResult: boolean;
  readonly requireNumeric: boolean;
}

const NUMBER_PREDICATES: Readonly<Record<string, PredicateSpec>> = {
  isNaN: {
    name: "Number.isNaN",
    floatHelper: "panio_is_nan_f32",
    intResult: false,
    missingResult: false,
    requireNumeric: false,
  },
  isFinite: {
    name: "Number.isFinite",
    floatHelper: "panio_is_finite_f32",
    intResult: true,
    missingResult: false,
    requireNumeric: false,
  },
  isInteger: {
    name: "Number.isInteger",
    floatHelper: "panio_is_integer_f32",
    intResult: true,
    missingResult: false,
    requireNumeric: false,
  },
  isSafeInteger: {
    name: "Number.isSafeInteger",
    floatHelper: "panio_is_safe_f32",
    intResult: true,
    i64Helper: "panio_is_safe_i64",
    missingResult: false,
    requireNumeric: false,
  },
};

const GLOBAL_PREDICATES: Readonly<Record<string, PredicateSpec>> = {
  isNaN: {
    name: "isNaN",
    floatHelper: "panio_is_nan_f32",
    intResult: false,
    missingResult: true,
    requireNumeric: true,
  },
  isFinite: {
    name: "isFinite",
    floatHelper: "panio_is_finite_f32",
    intResult: true,
    missingResult: false,
    requireNumeric: true,
  },
};

function constantBool(value: boolean): Expr {
  return { code: String(value), type: BOOL, constant: value };
}

function discard(code: string, result: boolean): Expr {
  return { code: `((void)${group(code)}, ${result})`, type: BOOL };
}

function discardExpr(expr: Expr, result: boolean): Expr {
  return expr.constant === undefined ? discard(expr.code, result) : constantBool(result);
}

function isObjectType(type: CType): boolean {
  return type.kind === "struct" || headerElement(type) !== undefined;
}

function isTextExpr({ type }: Expr): boolean {
  return isString(type) || isScalar(type, "symbol");
}

function isPrimitive(expr: Expr): boolean {
  return isNumeric(expr.type) || isScalar(expr.type, "bool") || isTextExpr(expr);
}

function isStaticNonValue(analysis: Analysis, node: Node): boolean {
  const target = unwrap(node);
  const ref = resolveRef(analysis, target);
  return (
    (ref?.kind === "record" && isObjectLiteralExpression(target)) || arraySource(ref) !== undefined
  );
}

function predicateHelper(value: Expr, spec: PredicateSpec): string | undefined {
  if (isScalar(value.type, "f32")) {
    return spec.floatHelper;
  }
  return isScalar(value.type, "i64") ? spec.i64Helper : undefined;
}

function predicateOnNumeric(codegen: Codegen, value: Expr, spec: PredicateSpec): Expr {
  const helper = predicateHelper(value, spec);
  return helper === undefined
    ? discardExpr(value, spec.intResult)
    : { code: `${use(codegen, helper)}(${value.code})`, type: BOOL };
}

function predicateOnPresent(
  scope: FunctionScope,
  arg: Node,
  value: Expr,
  spec: PredicateSpec,
): Expr {
  if (value === INVALID) {
    return INVALID;
  }
  if (isNumeric(value.type)) {
    return predicateOnNumeric(scope.codegen, value, spec);
  }
  return spec.requireNumeric
    ? fail(scope, arg, `\`${spec.name}\` only accepts numbers`)
    : discardExpr(value, false);
}

function combineOptionalCheck(isPresent: string, check: string, missingResult: boolean): Expr {
  const code = missingResult ? `(!${group(isPresent)} || ${check})` : `(${isPresent} && ${check})`;
  return { code, type: BOOL };
}

function optionalIntPredicate(
  isPresent: string,
  { intResult, missingResult }: PredicateSpec,
): Expr {
  if (intResult === missingResult) {
    return discard(isPresent, intResult);
  }
  return { code: intResult ? isPresent : `!${group(isPresent)}`, type: BOOL };
}

function predicateOnOptional(scope: FunctionScope, arg: Node, spec: PredicateSpec): Expr {
  const { isPresent, value } = optionalValue(scope, arg);
  if (value === INVALID) {
    return INVALID;
  }
  if (isPresent === undefined) {
    return predicateOnPresent(scope, arg, value, spec);
  }
  if (isPresent === "false") {
    return constantBool(spec.missingResult);
  }
  if (!isNumeric(value.type)) {
    return spec.requireNumeric
      ? fail(scope, arg, `\`${spec.name}\` only accepts numbers`)
      : discard(isPresent, false);
  }
  const helper = predicateHelper(value, spec);
  return helper === undefined
    ? optionalIntPredicate(isPresent, spec)
    : combineOptionalCheck(
        isPresent,
        `${use(scope.codegen, helper)}(${value.code})`,
        spec.missingResult,
      );
}

function runObjectEffects(scope: FunctionScope, record: ObjectLiteralExpression): void {
  const { analysis } = scope.codegen;
  for (const property of record.properties) {
    const value = isSpreadAssignment(property) ? property.expression : entryOf(property)?.value;
    if (value !== undefined && !isPure(analysis, value)) {
      lowerEffect(scope, value);
    }
  }
}

function runStaticNonValue(scope: FunctionScope, arg: Node): boolean {
  const target = unwrap(arg);
  if (arraySource(resolveRef(scope.codegen.analysis, target)) !== undefined) {
    arrayView(scope, target);
    return true;
  }
  if (isObjectLiteralExpression(target)) {
    runObjectEffects(scope, target);
    return true;
  }
  return false;
}

function predicateOnStatic(scope: FunctionScope, arg: Node, spec: PredicateSpec): Expr {
  if (spec.requireNumeric) {
    return fail(scope, arg, `\`${spec.name}\` only accepts numbers`);
  }
  if (isPure(scope.codegen.analysis, arg) || runStaticNonValue(scope, arg)) {
    return constantBool(false);
  }
  return fail(scope, arg, `\`${arg.getText()}\` has no static C equivalent`);
}

function lowerPredicate(scope: FunctionScope, arg: Node | undefined, spec: PredicateSpec): Expr {
  if (arg === undefined || isUndefined(scope, arg)) {
    return constantBool(spec.missingResult);
  }
  if (mayBeMissing(scope, arg)) {
    return predicateOnOptional(scope, arg, spec);
  }
  if (isStaticNonValue(scope.codegen.analysis, arg)) {
    return predicateOnStatic(scope, arg, spec);
  }
  return predicateOnPresent(scope, arg, lowerExpression(scope, arg), spec);
}

export function lowerNumberCall(
  scope: FunctionScope,
  call: CallExpression,
  name: string,
): Expr | undefined {
  const spec = Object.hasOwn(NUMBER_PREDICATES, name) ? NUMBER_PREDICATES[name] : undefined;
  return spec && lowerPredicate(scope, call.arguments[0], spec);
}

const NUMBER_ARG_ERROR =
  "`Number` only accepts numbers, booleans, `undefined`, or compile-time constant strings";

const NAN_EXPR: Expr = { code: "NAN", type: F32, constant: Number.NaN };

function lowerNumberPresent(scope: FunctionScope, call: CallExpression, value: Expr): Expr {
  if (value === INVALID) {
    return INVALID;
  }
  if (isNumeric(value.type)) {
    return value;
  }
  if (isScalar(value.type, "bool")) {
    return { code: `((uint8_t)${group(value.code)})`, type: U8 };
  }
  return fail(scope, call, NUMBER_ARG_ERROR);
}

function lowerNumberOptional(scope: FunctionScope, call: CallExpression, arg: Node): Expr {
  const { isPresent, value } = optionalValue(scope, arg);
  if (value === INVALID) {
    return INVALID;
  }
  if (isPresent === "false") {
    return NAN_EXPR;
  }
  if (isPresent === undefined) {
    return lowerNumberPresent(scope, call, value);
  }
  if (isNumeric(value.type)) {
    return { code: `(${isPresent} ? ${cast(value, F32)} : NAN)`, type: F32 };
  }
  if (isScalar(value.type, "bool")) {
    return { code: `(${isPresent} ? (${group(value.code)} ? 1.0f : 0.0f) : NAN)`, type: F32 };
  }
  return fail(scope, call, NUMBER_ARG_ERROR);
}

function lowerNumberConditional(
  scope: FunctionScope,
  call: CallExpression,
  target: ConditionalExpression,
): Expr {
  const condition = lowerCondition(scope, target.condition);
  const whenTrue = capture(scope, () => lowerNumberArg(scope, call, target.whenTrue));
  const whenFalse = capture(scope, () => lowerNumberArg(scope, call, target.whenFalse));
  if (whenTrue.value === INVALID || whenFalse.value === INVALID) {
    return INVALID;
  }
  const type = commonNumber([whenTrue.value, whenFalse.value]);
  const code = chooseCode(
    scope,
    type,
    condition,
    { ...whenTrue, value: cast(whenTrue.value, type) },
    { ...whenFalse, value: cast(whenFalse.value, type) },
  );
  return { code, type };
}

function lowerNumberDefined(scope: FunctionScope, call: CallExpression, arg: Node): Expr {
  const constant = evaluate(scope.codegen.analysis, arg);
  if (typeof constant === "string") {
    return constantExpr(scope, Number(constant));
  }
  if (mayBeMissing(scope, arg)) {
    return lowerNumberOptional(scope, call, arg);
  }
  if (isStaticNonValue(scope.codegen.analysis, arg)) {
    return fail(scope, call, NUMBER_ARG_ERROR);
  }
  return lowerNumberPresent(scope, call, lowerExpression(scope, arg));
}

function lowerNumberArg(scope: FunctionScope, call: CallExpression, arg: Node): Expr {
  const target = unwrap(arg);
  if (isUndefined(scope, target)) {
    return NAN_EXPR;
  }
  if (isVoidExpression(target)) {
    lowerEffect(scope, target.expression);
    return NAN_EXPR;
  }
  if (isComma(target)) {
    lowerEffect(scope, target.left);
    return lowerNumberArg(scope, call, target.right);
  }
  return isConditionalExpression(target)
    ? lowerNumberConditional(scope, call, target)
    : lowerNumberDefined(scope, call, arg);
}

function lowerNumberConversion(scope: FunctionScope, call: CallExpression): Expr {
  if (call.arguments.length === 0) {
    return { code: "0", type: I32, constant: 0 };
  }
  const [arg] = call.arguments;
  if (call.arguments.length > 1 || arg === undefined) {
    return fail(scope, call, "`Number` takes at most one argument");
  }
  return lowerNumberArg(scope, call, arg);
}

function lowerBoolean(scope: FunctionScope, call: CallExpression): Expr {
  const [argument] = call.arguments;
  return argument === undefined
    ? constantBool(false)
    : { code: lowerCondition(scope, argument), type: BOOL };
}

export function lowerGlobalCall(
  scope: FunctionScope,
  call: CallExpression,
  name: string,
): Expr | undefined {
  if (name === "Boolean") {
    return lowerBoolean(scope, call);
  }
  if (name === "Number") {
    return lowerNumberConversion(scope, call);
  }
  const spec = Object.hasOwn(GLOBAL_PREDICATES, name) ? GLOBAL_PREDICATES[name] : undefined;
  return spec && lowerPredicate(scope, call.arguments[0], spec);
}

function failObjectIdentity(scope: FunctionScope, node: Node): Expr {
  return fail(
    scope,
    node,
    "`Object.is` cannot compare structs or arrays; the device has no object identity",
  );
}

function isFloatOrNegZero({ type, constant }: Expr): boolean {
  return isScalar(type, "f32") || Object.is(constant, -0);
}

function samePrimitiveKind(left: Expr, right: Expr): boolean {
  return (
    (isScalar(left.type, "bool") && isScalar(right.type, "bool")) ||
    (isTextExpr(left) && isTextExpr(right))
  );
}

function discardPair(left: Expr, right: Expr): Expr {
  const parts = [left, right]
    .filter(({ constant }) => constant === undefined)
    .map(({ code }) => `(void)${group(code)}`);
  return parts.length === 0
    ? constantBool(false)
    : { code: `(${[...parts, "false"].join(", ")})`, type: BOOL };
}

function compareSameNumbers(codegen: Codegen, operands: OperandPair): Expr {
  const { left, right } = operands;
  const leftFloat = isFloatOrNegZero(left);
  const rightFloat = isFloatOrNegZero(right);
  if (leftFloat && rightFloat) {
    const code = `${use(codegen, "panio_f32_same")}(${cast(left, F32)}, ${cast(right, F32)})`;
    return { code, type: BOOL };
  }
  if (leftFloat || rightFloat) {
    const [f, i] = leftFloat ? [left, right] : [right, left];
    const code = `${use(codegen, "panio_f32_same_i64")}(${cast(f, F32)}, ${cast(i, I64)})`;
    return { code, type: BOOL };
  }
  return compareNumbers("==", operands);
}

function compareSamePrimitives(scope: FunctionScope, node: Node, operands: OperandPair): Expr {
  const { left, right } = operands;
  if (isNumeric(left.type) && isNumeric(right.type)) {
    return compareSameNumbers(scope.codegen, operands);
  }
  return samePrimitiveKind(left, right)
    ? compareValues(scope, node, "==", operands)
    : discardPair(left, right);
}

function compareSame(scope: FunctionScope, node: Node, operands: OperandPair): Expr {
  const { left, right } = operands;
  if (left === INVALID || right === INVALID) {
    return INVALID;
  }
  if (isObjectType(left.type) || isObjectType(right.type)) {
    return failObjectIdentity(scope, node);
  }
  return isPrimitive(left) && isPrimitive(right)
    ? compareSamePrimitives(scope, node, operands)
    : fail(scope, node, "`Object.is` does not support these operand types");
}

function compareWithUndefined(scope: FunctionScope, call: CallExpression, other: Node): Expr {
  if (mayBeMissing(scope, other)) {
    const { isPresent, value } = optionalValue(scope, other);
    if (value === INVALID) {
      return INVALID;
    }
    return isPresent === undefined
      ? discardExpr(value, false)
      : { code: `!${group(isPresent)}`, type: BOOL };
  }
  const { analysis } = scope.codegen;
  if (isStaticNonValue(analysis, other)) {
    return isPure(analysis, other) ? constantBool(false) : failObjectIdentity(scope, call);
  }
  const value = lowerExpression(scope, other);
  return value === INVALID ? INVALID : discardExpr(value, false);
}

function lowerDefinedObjectIs(
  scope: FunctionScope,
  call: CallExpression,
  leftNode: Node,
  rightNode: Node,
): Expr {
  const { analysis } = scope.codegen;
  if (isStaticNonValue(analysis, leftNode) || isStaticNonValue(analysis, rightNode)) {
    return failObjectIdentity(scope, call);
  }
  if (mayBeMissing(scope, leftNode) || mayBeMissing(scope, rightNode)) {
    return lowerOptionalComparison(scope, {
      node: call,
      left: leftNode,
      right: rightNode,
      compare: (operands) => compareSame(scope, call, operands),
    });
  }
  checkOperandOrder(scope, call, [leftNode, rightNode]);
  const left = lowerExpression(scope, leftNode);
  const right = lowerExpression(scope, rightNode);
  return compareSame(scope, call, { left, right });
}

function definedNode(scope: FunctionScope, node: Node | undefined): Node | undefined {
  return node === undefined || isUndefined(scope, node) ? undefined : node;
}

function lowerObjectIs(scope: FunctionScope, call: CallExpression): Expr {
  const leftNode = definedNode(scope, call.arguments[0]);
  const rightNode = definedNode(scope, call.arguments[1]);
  if (leftNode === undefined && rightNode === undefined) {
    return constantBool(true);
  }
  if (leftNode === undefined || rightNode === undefined) {
    return compareWithUndefined(scope, call, leftNode ?? rightNode ?? call);
  }
  return lowerDefinedObjectIs(scope, call, leftNode, rightNode);
}

export function lowerObjectCall(
  scope: FunctionScope,
  call: CallExpression,
  name: string,
): Expr | undefined {
  return name === "is" ? lowerObjectIs(scope, call) : undefined;
}

function isRegularArrayFact(analysis: Analysis, target: Node): boolean {
  const fact = analysis.project.facts.ofNode.get(target);
  if (fact?.kind === "sequence") {
    return fact.isTyped !== true;
  }
  if (fact?.kind === "maybeArray") {
    return fact.array.isTyped !== true;
  }
  return isArrayLiteralExpression(target) || filledArray(target) !== undefined;
}

function isArrayOnOptional(scope: FunctionScope, arg: Node): Expr {
  const { isPresent, value } = optionalValue(scope, arg);
  if (value === INVALID) {
    return INVALID;
  }
  if (isPresent === "false") {
    return constantBool(false);
  }
  const result = isRegularArrayFact(scope.codegen.analysis, unwrapSyntax(arg));
  if (isPresent === undefined) {
    return discardExpr(value, result);
  }
  return result ? { code: isPresent, type: BOOL } : discard(isPresent, false);
}

function isArrayOnStatic(scope: FunctionScope, arg: Node): Expr {
  const { analysis } = scope.codegen;
  const result = isRegularArrayFact(analysis, unwrapSyntax(arg));
  if (isPure(analysis, arg) || runStaticNonValue(scope, arg)) {
    return constantBool(result);
  }
  return fail(scope, arg, `\`${arg.getText()}\` has no static C equivalent`);
}

function isArrayOnConditional(scope: FunctionScope, node: ConditionalExpression): Expr {
  const condition = lowerCondition(scope, node.condition);
  const whenTrue = capture(scope, () => lowerIsArrayArg(scope, node.whenTrue));
  const whenFalse = capture(scope, () => lowerIsArrayArg(scope, node.whenFalse));
  if (whenTrue.value === INVALID || whenFalse.value === INVALID) {
    return INVALID;
  }
  const code = chooseCode(
    scope,
    BOOL,
    condition,
    { ...whenTrue, value: whenTrue.value.code },
    { ...whenFalse, value: whenFalse.value.code },
  );
  return { code, type: BOOL };
}

function lowerDefinedIsArray(scope: FunctionScope, arg: Node, target: Node): Expr {
  if (isConditionalExpression(target)) {
    return isArrayOnConditional(scope, target);
  }
  if (mayBeMissing(scope, arg)) {
    return isArrayOnOptional(scope, arg);
  }
  if (isStaticNonValue(scope.codegen.analysis, arg)) {
    return isArrayOnStatic(scope, arg);
  }
  const value = lowerExpression(scope, arg);
  return value === INVALID ? INVALID : discardExpr(value, false);
}

function lowerIsArrayArg(scope: FunctionScope, arg: Node | undefined): Expr {
  if (arg === undefined || isUndefined(scope, arg)) {
    return constantBool(false);
  }
  const target = unwrapSyntax(arg);
  if (isComma(target)) {
    lowerEffect(scope, target.left);
    return lowerIsArrayArg(scope, target.right);
  }
  return lowerDefinedIsArray(scope, arg, target);
}

export function lowerArrayStaticCall(
  scope: FunctionScope,
  call: CallExpression,
  name: string,
): Expr | undefined {
  return name === "isArray" ? lowerIsArrayArg(scope, call.arguments[0]) : undefined;
}
