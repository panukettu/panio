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
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
} from "typescript/ast";

import { arraySource } from "../analysis/arrays.ts";
import { evaluate } from "../analysis/constants.ts";
import { resolveRef } from "../analysis/refs.ts";
import { type NodeHandlers, handle, isOptionalChain, unwrap } from "../ast.ts";
import {
  BOOL,
  STRING,
  VOID,
  cIdentifier,
  isNumeric,
  isOptional,
  isScalar,
  optionalPlace,
  valueType,
} from "../ctypes.ts";
import { canvasOf } from "../drivers/methods.ts";
import { resolveBinding } from "../scope.ts";
import type {
  CType,
  Captured,
  Expr,
  FunctionScope,
  InstanceRef,
  OperandPair,
  Ref,
  StructType,
} from "../types.ts";
import { lowerAwait } from "./await.ts";
import { lowerCall, lowerResultCall } from "./calls.ts";
import { lowerLength } from "./elements.ts";
import { lowerQuotient } from "./math.ts";
import { COMPARISONS, NUMBER_OPERATORS, commonNumber, compareNumbers, toInt32 } from "./numbers.ts";
import {
  lowerMaybe,
  lowerNullish,
  lowerPresent,
  mayBeMissing,
  optionalValue,
} from "./optionals.ts";
import { checkOperandOrder } from "./order.ts";
import { isUndefined, lowerOptionalEquality, lowerPresence, optionalTruth } from "./presence.ts";
import { lowerRecord } from "./records.ts";
import {
  INVALID,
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
  return type.kind === "struct"
    ? type.fields.find((field) => field.name === cIdentifier(name))?.type
    : undefined;
}

export function stateExpr(scope: FunctionScope, name: string): Expr | undefined {
  const field = scope.codegen.model.state.get(name);
  return field?.kind === "scalar"
    ? { code: `g_state.${field.cName}`, type: field.type }
    : undefined;
}

function instanceProperty(
  scope: FunctionScope,
  { node }: InstanceRef,
  name: string,
): Expr | undefined {
  const device = scope.codegen.model.devices.get(node);
  const count = device?.kind === "NeoPixel" && name === "count" ? device.count : undefined;
  return count === undefined ? undefined : constantExpr(scope, count);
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

function staticMember(scope: FunctionScope, node: PropertyAccessExpression): Expr | undefined {
  const ref = resolveRef(scope.codegen.analysis, node);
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
  const known = staticMember(scope, node);
  if (known !== undefined) {
    return known;
  }
  if (isOptionalChain(node)) {
    return lowerPresent(scope, node);
  }
  const ref = resolveRef(scope.codegen.analysis, node.expression);
  return ref === undefined ? lowerField(scope, node) : lowerNamedMember(scope, node, ref);
}

/** A member of something that is not a value; only the length of an array is one. */
function lowerNamedMember(scope: FunctionScope, node: PropertyAccessExpression, ref: Ref): Expr {
  const isLength = node.name.text === "length" && arraySource(ref) !== undefined;
  return isLength
    ? lowerLength(scope, node.expression)
    : fail(scope, node, `\`${node.getText()}\` cannot be read on the device`);
}

function lowerField(scope: FunctionScope, node: PropertyAccessExpression): Expr {
  const owner = lowerExpression(scope, node.expression);
  const type = memberType(owner.type, node.name.text);
  if (type === undefined) {
    return owner === INVALID
      ? INVALID
      : fail(scope, node, `\`${node.name.text}\` is not a field of a plain struct`);
  }
  return { code: `${owner.code}.${cIdentifier(node.name.text)}`, type };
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
  return isScalar(type, "string") || isScalar(type, "symbol");
}

/** Two interned strings compare as symbols; any other pair character by character. */
function compareTexts(
  scope: FunctionScope,
  node: Node,
  operator: string,
  { left, right }: OperandPair,
): Expr | undefined {
  const sides = [left, right];
  const isDynamic = sides.some(
    ({ type, constant }) => isScalar(type, "string") && constant === undefined,
  );
  if (!isDynamic || !sides.every(isText)) {
    return undefined;
  }
  const args = sides.map((side) => coerce(scope, node, side, STRING)).join(", ");
  const equal = `${use(scope.codegen, "panio_text_equal")}(${args})`;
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

function lowerBinary(scope: FunctionScope, node: BinaryExpression): Expr {
  const { kind } = node.operatorToken;
  if (kind === SyntaxKind.QuestionQuestionToken) {
    return lowerNullish(scope, node);
  }
  const logical = LOGICAL[kind];
  if (logical !== undefined) {
    return lowerLogical(scope, node, logical);
  }
  const comparison = COMPARISONS[kind];
  return comparison === undefined
    ? (lowerTruncation(scope, node) ??
        combineNumbers(scope, node, kind, lowerOperands(scope, node)))
    : (lowerPresence(scope, node, comparison) ??
        lowerOptionalEquality(scope, node, comparison) ??
        compareValues(scope, node, comparison, lowerOperands(scope, node)));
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
  const type = commonType(left.value, right.value);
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

function commonType(left: Expr, right: Expr): CType {
  return isNumeric(left.type) && isNumeric(right.type) ? commonNumber([left, right]) : left.type;
}

/** Numbers are true unless they are zero or `NaN`; other types must already be boolean. */
export function truthOf(scope: FunctionScope, node: Node, expr: Expr): string {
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
  return isUndefined(scope, node) ? emptyOptional(type) : lowerMaybe(scope, node, type);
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
};

export function lowerExpression(scope: FunctionScope, node: Node): Expr {
  const target = unwrap(node);
  const constant = evaluate(scope.codegen.analysis, target);
  if (constant !== undefined) {
    return constantExpr(scope, constant);
  }
  const lowered = EXPRESSIONS[target.kind]?.(scope, target);
  return lowered ?? fail(scope, target, `\`${target.getText()}\` has no static C equivalent`);
}
