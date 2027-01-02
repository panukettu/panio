import {
  type BinaryExpression,
  type ConditionalExpression,
  type ElementAccessExpression,
  type Identifier,
  type Node,
  type PrefixUnaryExpression,
  type VoidExpression,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isIdentifier,
  isObjectLiteralExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isTemplateExpression,
  isVoidExpression,
} from "tsrs/ast";

import { arraySource } from "../analysis/arrays.ts";
import { evaluate, isPure, typedArrayBytes } from "../analysis/constants.ts";
import { accessKey, isArrayOwner, resolveRef } from "../analysis/refs.ts";
import { isConcatenation } from "../analysis/texts.ts";
import {
  type MemberNode,
  type NodeHandlers,
  handle,
  isComma,
  isMemberNode,
  isOptionalChain,
  unwrap,
  outermost,
} from "../ast.ts";
import {
  BOOL,
  F32,
  VOID,
  cIdentifier,
  isNumeric,
  isOptional,
  isScalar,
  optionalPlace,
  valueType,
  headerElement,
  isFlagged,
  isSlice,
  isString,
  SLICE,
  sizedType,
  typeName,
} from "../ctypes.ts";
import { canvasOf } from "../drivers/methods.ts";
import { resolveBinding } from "../scope.ts";
import type {
  Analysis,
  CType,
  Device,
  Captured,
  Expr,
  FunctionScope,
  InstanceRef,
  OperandPair,
  Ref,
  StructType,
  TypeFact,
} from "../types.ts";
import { lowerEffect } from "./assignments.ts";
import { lowerAwait } from "./await.ts";
import { lowerCall, lowerResultCall } from "./calls.ts";
import { channelLength, channelOf } from "./channels.ts";
import {
  lowerByteLength,
  lowerBytesPerElement,
  lowerLength,
  arrayView,
  headerPointer,
} from "./elements.ts";
import { requestProperty } from "./http.ts";
import { holdValue } from "./managed.ts";
import { lowerQuotient } from "./math.ts";
import { COMPARISONS, NUMBER_OPERATORS, commonNumber, compareNumbers, toInt32 } from "./numbers.ts";
import {
  lowerMaybe,
  lowerNullish,
  lowerPresent,
  mayBeMissing,
  optionalValue,
  isAsserted,
  isOptionalField,
  returnsWhole,
} from "./optionals.ts";
import { checkOperandOrder } from "./order.ts";
import { isUndefined, lowerOptionalEquality, lowerPresence, optionalTruth } from "./presence.ts";
import { lowerRecord } from "./records.ts";
import { stringView } from "./strings.ts";
import { lowerBuilt } from "./text.ts";
import { IN_RHS_ERROR, fieldOf, lowerInStruct, recordsOf } from "./unions.ts";
import {
  INVALID,
  borrowedText,
  capture,
  chooseCode,
  coerce,
  constantExpr,
  emptyOptional,
  fail,
  group,
  plain,
  symbolName,
  temporary,
  ungroup,
  use,
  isSameValue,
} from "./values.ts";

/* ---- Names and members ---- */

function missingLocal(scope: FunctionScope, node: Identifier): Expr {
  const { analysis } = scope.codegen;
  if (arraySource(resolveRef(analysis, node)) !== undefined) {
    const message =
      "a whole array is not a value; read its elements, call its methods, or pass it to a function";
    return fail(scope, node, message);
  }
  const message = `\`${node.text}\` has no value on the device; module-level values must be compile-time constants`;
  analysis.reporter.error(node, "NOT_CONSTANT", message);
  return INVALID;
}

function lowerIdentifier(scope: FunctionScope, node: Identifier): Expr {
  const binding = resolveBinding(scope.codegen.analysis.project, node);
  const local = binding?.kind === "declaration" ? scope.locals.get(binding.node) : undefined;
  if (local === undefined) {
    return missingLocal(scope, node);
  }
  const { type, code } = local;
  return isOptional(type)
    ? { code: `${code}.value`, type: valueType(optionalPlace(type)) }
    : { code, type: valueType(type) };
}

export function memberType(type: CType, name: string): CType | undefined {
  const records = type.kind === "struct" ? recordsOf(type) : [];
  return records.flatMap(({ fields }) => fields).find((field) => field.name === cIdentifier(name))
    ?.type;
}

function stateExpr(scope: FunctionScope, name: string): Expr | undefined {
  const field = scope.codegen.model.state.get(name);
  return field?.kind === "scalar"
    ? { code: `g_state.${field.cName}`, type: field.type }
    : undefined;
}

function deviceConstant(device: Device | undefined, name: string): number | undefined {
  if (device?.kind === "NeoPixel") {
    return name === "count" ? device.count : undefined;
  }
  return device?.kind === "Stepper" && name === "stepsPerRev" ? device.stepsPerRev : undefined;
}

function instanceProperty(
  scope: FunctionScope,
  { className, node }: InstanceRef,
  name: string,
): Expr | undefined {
  if (className === "Channel" && name === "length") {
    const channel = channelOf(scope.codegen, node);
    return channel ? channelLength(channel) : INVALID;
  }
  const value = deviceConstant(scope.codegen.model.devices.get(node), name);
  return value === undefined ? undefined : constantExpr(scope, value);
}

function canvasProperty(
  scope: FunctionScope,
  { node }: InstanceRef,
  name: string,
): Expr | undefined {
  const device = scope.codegen.model.devices.get(node);
  const canvas = device && canvasOf(device);
  const size = name === "width" || name === "height" ? canvas?.[name] : undefined;
  return size === undefined ? undefined : constantExpr(scope, size);
}

export function memberValue(scope: FunctionScope, ref: Ref | undefined): Expr | undefined {
  if (ref?.kind === "stateField") {
    return stateExpr(scope, ref.name);
  }
  if (ref?.kind !== "member") {
    return undefined;
  }
  const { owner, name } = ref;
  if (owner.kind === "instance") {
    return instanceProperty(scope, owner, name);
  }
  const isCanvas = owner.kind === "member" && owner.owner.kind === "instance";
  return isCanvas ? canvasProperty(scope, owner.owner, name) : undefined;
}

function lowerMember(scope: FunctionScope, node: MemberNode, key: string): Expr {
  const { analysis } = scope.codegen;
  if (isOptionalField(scope, node)) {
    return lowerPresent(scope, node);
  }
  const known =
    memberValue(scope, resolveRef(analysis, node)) ?? requestProperty(scope, node.expression, key);
  if (known !== undefined) {
    return known;
  }
  if (isOptionalChain(node)) {
    return lowerPresent(scope, node);
  }
  const ref = resolveRef(analysis, node.expression);
  const fact = analysis.project.facts.ofNode.get(unwrap(node.expression));
  return ref === undefined || (fact && isString(fact))
    ? lowerField(scope, node, key, lowerExpression(scope, node.expression))
    : lowerNamedMember(scope, node, key, ref);
}

function lowerElement(scope: FunctionScope, node: ElementAccessExpression): Expr {
  const { analysis } = scope.codegen;
  const key = accessKey(analysis, node);
  if (key !== undefined) {
    return lowerMember(scope, node, key);
  }
  return isArrayOwner(analysis, node.expression)
    ? lowerPresent(scope, node)
    : fail(scope, node, "bracket property keys must be compile-time constant strings or integers");
}

function lowerArrayMember(scope: FunctionScope, node: MemberNode, key: string): Expr | undefined {
  if (key === "length") {
    return lowerLength(scope, node.expression);
  }
  const bytes = typedArrayBytes(scope.codegen.analysis, node.expression);
  if (bytes === undefined) {
    return undefined;
  }
  if (key === "byteLength") {
    return lowerByteLength(scope, node.expression, bytes);
  }
  return key === "BYTES_PER_ELEMENT"
    ? lowerBytesPerElement(scope, node.expression, bytes)
    : undefined;
}

/** A member of something that is not a value, such as array `length` or typed array metadata. */
function lowerNamedMember(scope: FunctionScope, node: MemberNode, key: string, ref: Ref): Expr {
  const member = arraySource(ref) === undefined ? undefined : lowerArrayMember(scope, node, key);
  return member ?? fail(scope, node, `\`${node.getText()}\` cannot be read on the device`);
}

export function lowerField(scope: FunctionScope, node: MemberNode, key: string, owner: Expr): Expr {
  const field = fieldOf(scope, owner, key, node.expression, node);
  return owner === INVALID || field !== undefined
    ? (field ?? INVALID)
    : fail(scope, node, `\`${key}\` is not a field of a plain struct`);
}

/* ---- Operators ---- */

function compareSymbols(
  scope: FunctionScope,
  operator: string,
  { left, right }: OperandPair,
): Expr | undefined {
  const codes = [left, right].map((side) => {
    if (typeof side.constant === "string") {
      return symbolName(scope.codegen, side.constant);
    }
    return isScalar(side.type, "symbol") ? side.code : undefined;
  });
  const [a, b] = codes;
  return a === undefined || b === undefined
    ? undefined
    : { code: `(${a} ${operator} ${b})`, type: BOOL };
}

function isText({ type }: Expr): boolean {
  return isString(type) || isScalar(type, "symbol");
}

/** Two interned strings compare as symbols; any other pair character by character. */
function compareTexts(
  scope: FunctionScope,
  node: Node,
  operator: string,
  { left, right }: OperandPair,
): Expr | undefined {
  const sides = [left, right];
  const isDynamic = sides.some(({ type, constant }) => isString(type) && constant === undefined);
  if (!isDynamic || !sides.every(isText)) {
    return undefined;
  }
  const { text } = scope.codegen.analysis.project.facts;
  const type = sides.some((side) => isSlice(side.type)) ? SLICE : text;
  const [first = "", second = ""] = sides.map((side) =>
    isFlagged(type) && isScalar(side.type, "string")
      ? borrowedText(scope.codegen, side.code)
      : coerce(scope, node, side, type),
  );
  const equal = isSameValue(scope.codegen, type, first, second);
  return { code: `${operator === "==" ? "" : "!"}${equal}`, type: BOOL };
}

function compareTextOrder(
  scope: FunctionScope,
  operator: string,
  { left, right }: OperandPair,
): Expr | undefined {
  if (!isText(left) || !isText(right)) {
    return undefined;
  }
  const a = stringView(scope, left);
  const b = stringView(scope, right);
  if (a === undefined || b === undefined) {
    return undefined;
  }
  const cmp = `${use(scope.codegen, "panio_str_compare")}(${a}, ${b})`;
  return { code: `(${cmp} ${operator} 0)`, type: BOOL };
}

export function compareValues(
  scope: FunctionScope,
  node: Node,
  operator: string,
  operands: OperandPair,
): Expr {
  const { left, right } = operands;
  if (isNumeric(left.type) && isNumeric(right.type)) {
    return compareNumbers(operator, operands);
  }
  const isEquality = operator === "==" || operator === "!=";
  const compared = isEquality
    ? compareEqual(scope, node, operator, operands)
    : compareTextOrder(scope, operator, operands);
  return compared ?? failOperand(scope, node, operands);
}

function compareEqual(
  scope: FunctionScope,
  node: Node,
  operator: string,
  operands: OperandPair,
): Expr | undefined {
  const { left, right } = operands;
  return isScalar(left.type, "bool") && isScalar(right.type, "bool")
    ? { code: `(${left.code} ${operator} ${right.code})`, type: BOOL }
    : (compareTexts(scope, node, operator, operands) ?? compareSymbols(scope, operator, operands));
}

function failOperand(scope: FunctionScope, node: Node, { left, right }: OperandPair): Expr {
  return left === INVALID || right === INVALID
    ? INVALID
    : fail(scope, node, "this operator does not support these operand types");
}

function lowerFlag(scope: FunctionScope, node: Node): string {
  return mayBeMissing(scope, node)
    ? lowerCondition(scope, node)
    : coerce(scope, node, lowerExpression(scope, node), BOOL);
}

function lowerLogical(
  scope: FunctionScope,
  node: BinaryExpression,
  operator: string,
  lowerSide = lowerFlag,
): Expr {
  const left = lowerSide(scope, node.left);
  const right = capture(scope, () => lowerSide(scope, node.right));
  if (right.setup.length === 0) {
    return { code: `(${left} ${operator} ${right.value})`, type: BOOL };
  }
  const code =
    operator === "&&"
      ? chooseCode(scope, BOOL, left, right, plain("false"))
      : chooseCode(scope, BOOL, left, plain("true"), right);
  return { code, type: BOOL };
}

const LOGICAL: Partial<Record<SyntaxKind, string>> = {
  [SyntaxKind.AmpersandAmpersandToken]: "&&",
  [SyntaxKind.BarBarToken]: "||",
};

function materializeExpr(scope: FunctionScope, name: string, expr: Expr): Expr {
  if (expr === INVALID || expr.constant !== undefined || expr.type.kind === "void") {
    return expr;
  }
  const code = temporary(scope, name, expr.type);
  scope.lines.push(`${code} = ${expr.code};`);
  return { code, type: expr.type };
}

export function lowerOperands(scope: FunctionScope, node: BinaryExpression): OperandPair {
  checkOperandOrder(scope, node, [node.left, node.right]);
  const left = lowerExpression(scope, node.left);
  const right = capture(scope, () => lowerExpression(scope, node.right));
  if (right.setup.length === 0) {
    return { left, right: right.value };
  }
  const kept = materializeExpr(scope, "left", left);
  scope.lines.push(...right.setup);
  return { left: kept, right: right.value };
}

/** `a / b | 0` */
function lowerTruncation(scope: FunctionScope, node: BinaryExpression): Expr | undefined {
  const isTruncation =
    node.operatorToken.kind === SyntaxKind.BarToken &&
    evaluate(scope.codegen.analysis, node.right) === 0;
  const division = isTruncation ? lowerQuotient(scope, node.left, "panio_trunc_i32") : undefined;
  return division && toInt32(scope.codegen, division);
}

function isStaticRecord(analysis: Analysis, target: Node, ref: Ref | undefined): boolean {
  return (
    ref?.kind === "record" && (isObjectLiteralExpression(target) || isPure(analysis, ref.node))
  );
}

function typedStruct(fact: TypeFact | undefined): StructType | undefined {
  const type = fact && sizedType(fact);
  return type?.kind === "struct" ? type : undefined;
}

function lowerInTarget(
  scope: FunctionScope,
  node: Node,
  target: Node,
  fact: TypeFact | undefined,
): Expr {
  const { analysis } = scope.codegen;
  const ref = resolveRef(analysis, target);
  if (arraySource(ref) !== undefined || fact?.kind === "sequence") {
    return fail(scope, node, IN_RHS_ERROR);
  }
  const struct = typedStruct(fact);
  if (isStaticRecord(analysis, target, ref)) {
    return struct === undefined
      ? fail(scope, node, IN_RHS_ERROR)
      : { code: lowerAs(scope, node, struct), type: struct };
  }
  return isConditionalExpression(target) && struct !== undefined
    ? { code: lowerAs(scope, node, struct), type: struct }
    : lowerExpression(scope, node);
}

function lowerInRight(scope: FunctionScope, node: Node, outerFact?: TypeFact): Expr {
  const target = unwrap(node);
  const fact = scope.codegen.analysis.project.facts.ofNode.get(node) ?? outerFact;
  if (isComma(target)) {
    lowerEffect(scope, target.left);
    return lowerInRight(scope, target.right, fact);
  }
  return lowerInTarget(scope, node, target, fact);
}

function lowerIn(scope: FunctionScope, node: BinaryExpression): Expr {
  const key = evaluate(scope.codegen.analysis, node.left);
  if (typeof key !== "string") {
    return fail(scope, node.left, "`in` needs a compile-time constant string key");
  }
  return lowerInStruct(scope, node, key, lowerInRight(scope, node.right));
}

function lowerComparison(scope: FunctionScope, node: BinaryExpression, comparison: string): Expr {
  return (
    lowerPresence(scope, node, comparison) ??
    lowerOptionalEquality(scope, node, comparison) ??
    compareValues(scope, node, comparison, lowerOperands(scope, node))
  );
}

function lowerBinaryValue(scope: FunctionScope, node: BinaryExpression, kind: SyntaxKind): Expr {
  if (isConcatenation(scope.codegen.analysis, node)) {
    return lowerBuilt(scope, node);
  }
  const comparison = COMPARISONS[kind];
  return comparison === undefined
    ? (lowerTruncation(scope, node) ??
        combineNumbers(scope, node, kind, lowerOperands(scope, node)))
    : lowerComparison(scope, node, comparison);
}

export function isWholeArray(analysis: Analysis, node: Node): boolean {
  const right = unwrap(node);
  const kind = analysis.project.facts.ofNode.get(right)?.kind;
  return (
    kind === "sequence" ||
    kind === "maybeArray" ||
    arraySource(resolveRef(analysis, right)) !== undefined
  );
}

function lowerComma(scope: FunctionScope, node: BinaryExpression): Expr {
  if (isWholeArray(scope.codegen.analysis, node.right)) {
    return fail(scope, node, "a comma expression cannot evaluate to a whole array");
  }
  lowerEffect(scope, node.left);
  return lowerExpression(scope, node.right);
}

function lowerBinary(scope: FunctionScope, node: BinaryExpression): Expr {
  const { kind } = node.operatorToken;
  if (kind === SyntaxKind.CommaToken) {
    return lowerComma(scope, node);
  }
  if (kind === SyntaxKind.InKeyword) {
    return lowerIn(scope, node);
  }
  if (kind === SyntaxKind.QuestionQuestionToken) {
    return lowerNullish(scope, node);
  }
  const logical = LOGICAL[kind];
  return logical === undefined
    ? lowerBinaryValue(scope, node, kind)
    : lowerLogical(scope, node, logical);
}

export function combineNumbers(
  scope: FunctionScope,
  node: Node,
  operator: SyntaxKind,
  operands: OperandPair,
): Expr {
  const lowering = NUMBER_OPERATORS[operator];
  const isValid = isNumeric(operands.left.type) && isNumeric(operands.right.type);
  return lowering !== undefined && isValid
    ? lowering(scope.codegen, operands)
    : failOperand(scope, node, operands);
}

function lowerVoid(scope: FunctionScope, node: VoidExpression): Expr {
  lowerEffect(scope, node.expression);
  return { code: "", type: VOID };
}

function lowerPrefix(scope: FunctionScope, node: PrefixUnaryExpression): Expr {
  if (node.operator === SyntaxKind.ExclamationToken) {
    return { code: `!${group(lowerCondition(scope, node.operand))}`, type: BOOL };
  }
  const operand = lowerExpression(scope, node.operand);
  const zero = constantExpr(scope, 0);
  if (node.operator === SyntaxKind.MinusToken) {
    if (isScalar(operand.type, "f32")) {
      return { code: `(-${group(operand.code)})`, type: F32 };
    }
    return combineNumbers(scope, node, SyntaxKind.MinusToken, { left: zero, right: operand });
  }
  if (node.operator === SyntaxKind.TildeToken) {
    const ones = constantExpr(scope, -1);
    return combineNumbers(scope, node, SyntaxKind.CaretToken, { left: operand, right: ones });
  }
  return node.operator === SyntaxKind.PlusToken
    ? operand
    : fail(scope, node, "`++` and `--` must be statements of their own");
}

function lowerConditional(scope: FunctionScope, node: ConditionalExpression): Expr {
  const condition = lowerCondition(scope, node.condition);
  const left = capture(scope, () => lowerExpression(scope, node.whenTrue));
  const right = capture(scope, () => lowerExpression(scope, node.whenFalse));
  if (left.value === INVALID || right.value === INVALID) {
    return INVALID;
  }
  const type = commonType(scope, node, left.value, right.value);
  if (type.kind === "void" && right.value.type.kind === "void") {
    return branch(scope, condition, left, right);
  }
  const code = chooseCode(
    scope,
    type,
    condition,
    { ...left, value: coerce(scope, node.whenTrue, left.value, type) },
    { ...right, value: coerce(scope, node.whenFalse, right.value, type) },
  );
  return { code, type };
}

/** `test ? f() : g()` where neither side has a value. */
function branch(
  scope: FunctionScope,
  test: string,
  whenTrue: Captured<Expr>,
  whenFalse: Captured<Expr>,
): Expr {
  const [left, right] = [whenTrue, whenFalse].map(({ setup, value: { code } }) =>
    code === "" ? setup : [...setup, `${code};`],
  );
  scope.lines.push(`if (${ungroup(test)}) {`, ...(left ?? []), "} else {", ...(right ?? []), "}");
  return { code: "", type: VOID };
}

function commonType(scope: FunctionScope, node: Node, left: Expr, right: Expr): CType {
  if (isNumeric(left.type) && isNumeric(right.type)) {
    return commonNumber([left, right]);
  }
  const fact = scope.codegen.analysis.project.facts.ofNode.get(node);
  const isSame = typeName(left.type) === typeName(right.type);
  return (isSame ? undefined : fact && sizedType(fact)) ?? left.type;
}

function truthOfText(scope: FunctionScope, node: Node, expr: Expr): string | undefined {
  if (typeof expr.constant === "string") {
    return String(expr.constant.length > 0);
  }
  const length = isString(expr.type) ? fieldOf(scope, expr, "length", node) : undefined;
  if (length !== undefined) {
    return `(${length.code} > 0)`;
  }
  return isScalar(expr.type, "symbol")
    ? `(${group(expr.code)} != ${symbolName(scope.codegen, "")})`
    : undefined;
}

function truthOfObject({ code, type }: Expr): string {
  return isOptional(type) ? `${group(code)}.some` : `((void)${group(code)}, true)`;
}

/** Numbers are true unless they are zero or `NaN`, and strings unless they are empty. */
export function truthOf(scope: FunctionScope, node: Node, expr: Expr): string {
  if (expr === INVALID) {
    return "false";
  }
  const text = truthOfText(scope, node, expr);
  if (text !== undefined) {
    return text;
  }
  if (isScalar(expr.type, "f32")) {
    return `${use(scope.codegen, "panio_bool_f32")}(${expr.code})`;
  }
  if (expr.type.kind === "struct" || headerElement(expr.type) !== undefined) {
    return truthOfObject(expr);
  }
  return isNumeric(expr.type) ? `(${expr.code} != 0)` : coerce(scope, node, expr, BOOL);
}

function arrayTruth(scope: FunctionScope, target: Node): string | undefined {
  const { analysis } = scope.codegen;
  if (arraySource(resolveRef(analysis, target)) === undefined) {
    return undefined;
  }
  if (!isPure(analysis, target)) {
    arrayView(scope, target);
  }
  return "true";
}

function lowerConditionValue(scope: FunctionScope, node: Node, target: Node): string {
  const constant = evaluate(scope.codegen.analysis, target);
  if (constant !== undefined) {
    return truthOf(scope, node, constantExpr(scope, constant, node));
  }
  const logical = isBinaryExpression(target) ? LOGICAL[target.operatorToken.kind] : undefined;
  if (isBinaryExpression(target) && logical !== undefined) {
    return lowerLogical(scope, target, logical, lowerCondition).code;
  }
  if (mayBeMissing(scope, node)) {
    return optionalTruth(scope, node, optionalValue(scope, node));
  }
  return arrayTruth(scope, target) ?? truthOf(scope, node, lowerExpression(scope, node));
}

export function lowerCondition(scope: FunctionScope, node: Node): string {
  const target = unwrap(node);
  if (isUndefined(scope, target)) {
    return "false";
  }
  if (isComma(target)) {
    lowerEffect(scope, target.left);
    return lowerCondition(scope, target.right);
  }
  if (isVoidExpression(target)) {
    lowerEffect(scope, target.expression);
    return "false";
  }
  return lowerConditionValue(scope, node, target);
}

/* ---- Structs ---- */

function lowerOptional(scope: FunctionScope, node: Node, type: StructType): string {
  if (isUndefined(scope, node)) {
    return emptyOptional(scope.codegen, type);
  }
  if (isVoidExpression(node)) {
    lowerEffect(scope, node.expression);
    return emptyOptional(scope.codegen, type);
  }
  return holdValue(scope, node, { code: lowerMaybe(scope, node, type), type }).code;
}

function holdsArray(type: CType): boolean {
  if (headerElement(type) !== undefined) {
    return true;
  }
  return (
    (type.kind === "struct" || type.kind === "union") &&
    type.fields.some((field) => holdsArray(field.type))
  );
}

function lowerStruct(scope: FunctionScope, node: Node, type: StructType): string | undefined {
  const target = unwrap(node);
  if (type.role === "optional") {
    return lowerOptional(scope, target, type);
  }
  const ref = resolveRef(scope.codegen.analysis, target);
  if (ref?.kind === "record") {
    if (scope.codegen.analysis.heap === undefined && holdsArray(type)) {
      const message =
        "an array held by another value needs a heap. Set `memory.heap` in panio.config.ts";
      scope.codegen.analysis.reporter.error(node, "DYNAMIC_ALLOC", message);
      return INVALID.code;
    }
    return lowerRecord(scope, ref.node, type);
  }
  return isCallExpression(target) ? lowerResultCall(scope, target, type) : undefined;
}

function lowerAsConditional(
  scope: FunctionScope,
  target: ConditionalExpression,
  type: CType,
): string {
  const condition = lowerCondition(scope, target.condition);
  const whenTrue = capture(scope, () => lowerAs(scope, target.whenTrue, type));
  const whenFalse = capture(scope, () => lowerAs(scope, target.whenFalse, type));
  return chooseCode(scope, type, condition, whenTrue, whenFalse);
}

function lowerAsComma(scope: FunctionScope, target: BinaryExpression, type: CType): string {
  if (isWholeArray(scope.codegen.analysis, target.right)) {
    return fail(scope, target, "a comma expression cannot evaluate to a whole array").code;
  }
  lowerEffect(scope, target.left);
  return lowerAs(scope, target.right, type);
}

/** Lowers `node` for a place of the given type, which also types literals. */
export function lowerAs(scope: FunctionScope, node: Node, type: CType): string {
  const target = unwrap(node);
  if (isComma(target)) {
    return lowerAsComma(scope, target, type);
  }
  if (isConditionalExpression(target) && evaluate(scope.codegen.analysis, target) === undefined) {
    return lowerAsConditional(scope, target, type);
  }
  const element = headerElement(type);
  if (element !== undefined) {
    scope.expected.set(target, element);
  }
  const struct = type.kind === "struct" ? lowerStruct(scope, node, type) : undefined;
  return struct ?? coerce(scope, node, lowerExpression(scope, node), type);
}

const EXPRESSIONS: NodeHandlers<FunctionScope, Expr> = {
  [SyntaxKind.Identifier]: handle(isIdentifier, lowerIdentifier),
  [SyntaxKind.PropertyAccessExpression]: handle(isPropertyAccessExpression, (scope, node) =>
    lowerMember(scope, node, node.name.text),
  ),
  [SyntaxKind.ElementAccessExpression]: handle(isElementAccessExpression, lowerElement),
  [SyntaxKind.BinaryExpression]: handle(isBinaryExpression, lowerBinary),
  [SyntaxKind.PrefixUnaryExpression]: handle(isPrefixUnaryExpression, lowerPrefix),
  [SyntaxKind.VoidExpression]: handle(isVoidExpression, lowerVoid),
  [SyntaxKind.ConditionalExpression]: handle(isConditionalExpression, lowerConditional),
  [SyntaxKind.CallExpression]: handle(isCallExpression, lowerCall),
  [SyntaxKind.AwaitExpression]: handle(isAwaitExpression, lowerAwait),
  [SyntaxKind.TemplateExpression]: handle(isTemplateExpression, lowerBuilt),
};

/** Reads the value of an expression from where it is, without keeping it there. */
export function lowerRead(scope: FunctionScope, node: Node): Expr {
  const target = unwrap(node);
  const lowered = EXPRESSIONS[target.kind]?.(scope, target);
  return lowered ?? fail(scope, target, `\`${target.getText()}\` has no static C equivalent`);
}

const PLACES = new Set([
  SyntaxKind.BinaryExpression,
  SyntaxKind.ElementAccessExpression,
  SyntaxKind.PropertyAccessExpression,
]);

/** Whether only a part of the value is needed, which is then what has to stay. */
function isOwner(analysis: Analysis, node: Node): boolean {
  const expression = outermost(node);
  const { parent } = expression;
  return (
    isMemberNode(parent) &&
    parent.expression === expression &&
    accessKey(analysis, parent) !== undefined
  );
}

function heldRead(scope: FunctionScope, node: Node): Expr {
  const value = lowerRead(scope, node);
  return PLACES.has(node.kind) && !isOwner(scope.codegen.analysis, node)
    ? holdValue(scope, node, value)
    : value;
}

export function lowerExpression(scope: FunctionScope, node: Node): Expr {
  const { analysis } = scope.codegen;
  const target = unwrap(node);
  const constant = evaluate(analysis, target);
  if (constant !== undefined) {
    return constantExpr(scope, constant, node);
  }
  if (analysis.heap !== undefined && arraySource(resolveRef(analysis, target)) !== undefined) {
    const array = arrayView(scope, target);
    return array === undefined ? INVALID : headerPointer(array);
  }
  return isCallExpression(target) && isAsserted(target) && returnsWhole(scope, target)
    ? lowerPresent(scope, target)
    : heldRead(scope, target);
}
