import {
  type BinaryExpression,
  type ConditionalExpression,
  type Identifier,
  type Node,
  type PrefixUnaryExpression,
  type PropertyAccessExpression,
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
} from "tsrs/ast";

import { arraySource } from "../analysis/arrays.ts";
import { evaluate, isPure } from "../analysis/constants.ts";
import { resolveRef } from "../analysis/refs.ts";
import { isConcatenation } from "../analysis/texts.ts";
import { type NodeHandlers, handle, isOptionalChain, unwrap, outermost } from "../ast.ts";
import {
  BOOL,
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
import { lowerAwait } from "./await.ts";
import { lowerCall, lowerResultCall } from "./calls.ts";
import { channelLength, channelOf } from "./channels.ts";
import { lowerLength, arrayView, headerPointer } from "./elements.ts";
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

function lowerProperty(scope: FunctionScope, node: PropertyAccessExpression): Expr {
  const { analysis } = scope.codegen;
  if (isOptionalField(scope, node)) {
    return lowerPresent(scope, node);
  }
  const known =
    memberValue(scope, resolveRef(analysis, node)) ??
    requestProperty(scope, node.expression, node.name.text);
  if (known !== undefined) {
    return known;
  }
  if (isOptionalChain(node)) {
    return lowerPresent(scope, node);
  }
  const ref = resolveRef(analysis, node.expression);
  const fact = analysis.project.facts.ofNode.get(unwrap(node.expression));
  return ref === undefined || (fact && isString(fact))
    ? lowerField(scope, node, lowerExpression(scope, node.expression))
    : lowerNamedMember(scope, node, ref);
}

/** A member of something that is not a value; only the length of an array is one. */
function lowerNamedMember(scope: FunctionScope, node: PropertyAccessExpression, ref: Ref): Expr {
  const isLength = node.name.text === "length" && arraySource(ref) !== undefined;
  return isLength
    ? lowerLength(scope, node.expression)
    : fail(scope, node, `\`${node.getText()}\` cannot be read on the device`);
}

export function lowerField(
  scope: FunctionScope,
  node: PropertyAccessExpression,
  owner: Expr,
): Expr {
  const field = fieldOf(scope, owner, node.name.text, node.expression, node);
  return owner === INVALID || field !== undefined
    ? (field ?? INVALID)
    : fail(scope, node, `\`${node.name.text}\` is not a field of a plain struct`);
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
  const equality = isEquality ? compareEqual(scope, node, operator, operands) : undefined;
  return equality ?? failOperand(scope, node, operands);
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

export function lowerOperands(scope: FunctionScope, node: BinaryExpression): OperandPair {
  checkOperandOrder(scope, node, [node.left, node.right]);
  return { left: lowerExpression(scope, node.left), right: lowerExpression(scope, node.right) };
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

function lowerInRight(scope: FunctionScope, node: Node): Expr {
  const { analysis } = scope.codegen;
  const target = unwrap(node);
  const ref = resolveRef(analysis, target);
  const fact = analysis.project.facts.ofNode.get(node);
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

function lowerBinary(scope: FunctionScope, node: BinaryExpression): Expr {
  const { kind } = node.operatorToken;
  if (kind === SyntaxKind.InKeyword) {
    return lowerIn(scope, node);
  }
  if (kind === SyntaxKind.QuestionQuestionToken) {
    return lowerNullish(scope, node);
  }
  const logical = LOGICAL[kind];
  if (logical !== undefined) {
    return lowerLogical(scope, node, logical);
  }
  if (isConcatenation(scope.codegen.analysis, node)) {
    return lowerBuilt(scope, node);
  }
  const comparison = COMPARISONS[kind];
  return comparison === undefined
    ? (lowerTruncation(scope, node) ??
        combineNumbers(scope, node, kind, lowerOperands(scope, node)))
    : lowerComparison(scope, node, comparison);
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

function lowerPrefix(scope: FunctionScope, node: PrefixUnaryExpression): Expr {
  if (node.operator === SyntaxKind.ExclamationToken) {
    return { code: `!${group(lowerCondition(scope, node.operand))}`, type: BOOL };
  }
  const operand = lowerExpression(scope, node.operand);
  const zero = constantExpr(scope, 0);
  if (node.operator === SyntaxKind.MinusToken) {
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

/** Numbers are true unless they are zero or `NaN`, and strings unless they are empty. */
export function truthOf(scope: FunctionScope, node: Node, expr: Expr): string {
  if (typeof expr.constant === "string") {
    return String(expr.constant.length > 0);
  }
  const length = isString(expr.type) ? fieldOf(scope, expr, "length", node) : undefined;
  if (length !== undefined) {
    return `(${length.code} > 0)`;
  }
  if (isScalar(expr.type, "symbol")) {
    return `(${group(expr.code)} != ${symbolName(scope.codegen, "")})`;
  }
  if (isScalar(expr.type, "f32")) {
    return `${use(scope.codegen, "panio_bool_f32")}(${expr.code})`;
  }
  return isNumeric(expr.type) ? `(${expr.code} != 0)` : coerce(scope, node, expr, BOOL);
}

export function lowerCondition(scope: FunctionScope, node: Node): string {
  const target = unwrap(node);
  const logical = isBinaryExpression(target) ? LOGICAL[target.operatorToken.kind] : undefined;
  if (isBinaryExpression(target) && logical !== undefined) {
    return lowerLogical(scope, target, logical, lowerCondition).code;
  }
  return mayBeMissing(scope, node)
    ? optionalTruth(scope, node, optionalValue(scope, node))
    : truthOf(scope, node, lowerExpression(scope, node));
}

/* ---- Structs ---- */

function lowerOptional(scope: FunctionScope, node: Node, type: StructType): string {
  return isUndefined(scope, node)
    ? emptyOptional(scope.codegen, type)
    : holdValue(scope, node, { code: lowerMaybe(scope, node, type), type }).code;
}

function lowerStruct(scope: FunctionScope, node: Node, type: StructType): string | undefined {
  const target = unwrap(node);
  if (type.role === "optional") {
    return lowerOptional(scope, target, type);
  }
  const ref = resolveRef(scope.codegen.analysis, target);
  if (ref?.kind === "record") {
    return lowerRecord(scope, ref.node, type);
  }
  return isCallExpression(target) ? lowerResultCall(scope, target, type) : undefined;
}

/** Lowers `node` for a place of the given type, which also types literals. */
export function lowerAs(scope: FunctionScope, node: Node, type: CType): string {
  const target = unwrap(node);
  if (isConditionalExpression(target)) {
    const condition = lowerCondition(scope, target.condition);
    const whenTrue = capture(scope, () => lowerAs(scope, target.whenTrue, type));
    const whenFalse = capture(scope, () => lowerAs(scope, target.whenFalse, type));
    return chooseCode(scope, type, condition, whenTrue, whenFalse);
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
  [SyntaxKind.PropertyAccessExpression]: handle(isPropertyAccessExpression, lowerProperty),
  [SyntaxKind.ElementAccessExpression]: handle(isElementAccessExpression, lowerPresent),
  [SyntaxKind.BinaryExpression]: handle(isBinaryExpression, lowerBinary),
  [SyntaxKind.PrefixUnaryExpression]: handle(isPrefixUnaryExpression, lowerPrefix),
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
function isOwner(node: Node): boolean {
  const expression = outermost(node);
  const { parent } = expression;
  return isPropertyAccessExpression(parent) && parent.expression === expression;
}

function heldRead(scope: FunctionScope, node: Node): Expr {
  const value = lowerRead(scope, node);
  return PLACES.has(node.kind) && !isOwner(node) ? holdValue(scope, node, value) : value;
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
