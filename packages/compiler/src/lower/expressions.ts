import {
  type BinaryExpression,
  type ConditionalExpression,
  type Identifier,
  type Node,
  type ObjectLiteralExpression,
  type PrefixUnaryExpression,
  type PropertyAccessExpression,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isIdentifier,
  isObjectLiteralExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
} from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { propertyKey, recordProperty, resolveRef } from "../analysis/refs.ts";
import { type NodeHandlers, handle, unwrap } from "../ast.ts";
import { BOOL, STRING, cIdentifier, isNumeric, isScalar } from "../ctypes.ts";
import { canvasOf } from "../drivers/methods.ts";
import { resolveBinding } from "../scope.ts";
import type { CType, Expr, FunctionScope, InstanceRef, OperandPair, StructType } from "../types.ts";
import { lowerAwait } from "./await.ts";
import { lowerCall, lowerResultCall } from "./calls.ts";
import { integerDivision } from "./math.ts";
import { COMPARISONS, NUMBER_OPERATORS, commonNumber, compareNumbers, toInt32 } from "./numbers.ts";
import { checkOperandOrder } from "./order.ts";
import { INVALID, cast, coerce, constantExpr, fail, group, symbolName, use } from "./values.ts";

/* ---- Names and members ---- */

function lowerIdentifier(scope: FunctionScope, node: Identifier): Expr {
  const { analysis } = scope.codegen;
  const binding = resolveBinding(analysis.project, node);
  const local = binding?.kind === "declaration" ? scope.locals.get(binding.node) : undefined;
  if (local === undefined) {
    const message = `\`${node.text}\` has no value on the device; module-level values must be compile-time constants`;
    analysis.reporter.error(node, "NOT_CONSTANT", message);
    return INVALID;
  }
  const { type, code } = local;
  const value =
    type.kind === "struct" && type.role === "optional" ? memberType(type, "value") : undefined;
  return value === undefined ? { code, type } : { code: `${code}.value`, type: value };
}

export function memberType(type: CType, name: string): CType | undefined {
  return type.kind === "struct"
    ? type.fields.find((field) => field.name === cIdentifier(name))?.type
    : undefined;
}

export function stateExpr(scope: FunctionScope, name: string): Expr | undefined {
  const field = scope.codegen.model.state.get(name);
  return field && { code: `g_state.${field.cName}`, type: field.type };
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
  const isStatic = resolveRef(scope.codegen.analysis, node.expression) !== undefined;
  if (isStatic || node.questionDotToken !== undefined) {
    return fail(scope, node, `\`${node.getText()}\` cannot be read on the device`);
  }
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

function isUndefined({ codegen }: FunctionScope, node: Node): boolean {
  const ref = resolveRef(codegen.analysis, node);
  return ref?.kind === "global" && ref.name === "undefined";
}

/** The value of an expression without unwrapping optional variables. */
function lowerWhole(scope: FunctionScope, node: Node): Expr {
  const target = unwrap(node);
  const binding = isIdentifier(target)
    ? resolveBinding(scope.codegen.analysis.project, target)
    : undefined;
  const local = binding?.kind === "declaration" ? scope.locals.get(binding.node) : undefined;
  return local ?? lowerExpression(scope, target);
}

/** `x === undefined` tests the flag of an optional value; anywhere else it unwraps. */
function lowerPresence(
  scope: FunctionScope,
  node: BinaryExpression,
  operator: string,
): Expr | undefined {
  const operand = isUndefined(scope, node.right) ? node.left : node.right;
  if (operand === node.right && !isUndefined(scope, node.left)) {
    return undefined;
  }
  const { code, type } = lowerWhole(scope, operand);
  return type.kind === "struct" && type.role === "optional"
    ? { code: `${operator === "==" ? "!" : ""}${code}.some`, type: BOOL }
    : fail(scope, node, "only optional values compare to `undefined`");
}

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

function lowerLogical(scope: FunctionScope, node: BinaryExpression, operator: string): Expr {
  const left = coerce(scope, node.left, lowerExpression(scope, node.left), BOOL);
  const right = coerce(scope, node.right, lowerExpression(scope, node.right), BOOL);
  return { code: `(${left} ${operator} ${right})`, type: BOOL };
}

const LOGICAL: Partial<Record<SyntaxKind, string>> = {
  [SyntaxKind.AmpersandAmpersandToken]: "&&",
  [SyntaxKind.BarBarToken]: "||",
};

function lowerOperands(scope: FunctionScope, node: BinaryExpression): OperandPair {
  checkOperandOrder(scope, node, [node.left, node.right]);
  return { left: lowerExpression(scope, node.left), right: lowerExpression(scope, node.right) };
}

/** `a / b | 0` */
function lowerTruncation(scope: FunctionScope, node: BinaryExpression): Expr | undefined {
  const isTruncation =
    node.operatorToken.kind === SyntaxKind.BarToken &&
    evaluate(scope.codegen.analysis, node.right) === 0;
  const division = isTruncation ? integerDivision(scope, node.left, false) : undefined;
  return division && toInt32(scope.codegen, division);
}

function lowerBinary(scope: FunctionScope, node: BinaryExpression): Expr {
  const { kind } = node.operatorToken;
  const logical = LOGICAL[kind];
  if (logical !== undefined) {
    return lowerLogical(scope, node, logical);
  }
  const comparison = COMPARISONS[kind];
  return comparison === undefined
    ? (lowerTruncation(scope, node) ??
        combineNumbers(scope, node, kind, lowerOperands(scope, node)))
    : (lowerPresence(scope, node, comparison) ??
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
  const left = lowerExpression(scope, node.whenTrue);
  const right = lowerExpression(scope, node.whenFalse);
  if (isNumeric(left.type) && isNumeric(right.type)) {
    const type = commonNumber({ left, right });
    return { code: `(${condition} ? ${cast(left, type)} : ${cast(right, type)})`, type };
  }
  const whenFalse = coerce(scope, node.whenFalse, right, left.type);
  return { code: `(${condition} ? ${left.code} : ${whenFalse})`, type: left.type };
}

/** Numbers are true when non-zero; other types must already be boolean. */
export function lowerCondition(scope: FunctionScope, node: Node): string {
  const expr = lowerExpression(scope, node);
  if (isNumeric(expr.type)) {
    return `(${expr.code} != 0)`;
  }
  return coerce(scope, node, expr, BOOL);
}

/* ---- Structs ---- */

function literalValues(node: ObjectLiteralExpression): ReadonlyMap<string, Node> {
  const values = new Map<string, Node>();
  for (const property of node.properties) {
    const isNamed = isPropertyAssignment(property) || isShorthandPropertyAssignment(property);
    const key = isNamed ? propertyKey(property.name) : undefined;
    const value = key === undefined ? undefined : recordProperty(node, key);
    if (key !== undefined && value !== undefined) {
      values.set(cIdentifier(key), value);
    }
  }
  return values;
}

function lowerRecord(
  scope: FunctionScope,
  node: ObjectLiteralExpression,
  type: StructType,
): string {
  const values = literalValues(node);
  checkOperandOrder(scope, node, [...values.values()]);
  const fields = type.fields.map((field) => {
    const value = values.get(field.name);
    return value === undefined
      ? fail(scope, node, `the literal must list \`${field.name}\` by name`).code
      : `.${field.name} = ${lowerAs(scope, value, field.type)}`;
  });
  return `(${type.name}){${fields.join(", ")}}`;
}

function lowerOptional(scope: FunctionScope, node: Node, type: StructType): string {
  const target = unwrap(node);
  const ref = resolveRef(scope.codegen.analysis, target);
  if (ref?.kind === "global" && ref.name === "undefined") {
    return `(${type.name}){.some = false}`;
  }
  const expr = lowerExpression(scope, target);
  const value = memberType(type, "value");
  return value === undefined || expr.type === type
    ? expr.code
    : `(${type.name}){.some = true, .value = ${coerce(scope, node, expr, value)}}`;
}

function lowerStruct(scope: FunctionScope, node: Node, type: StructType): string | undefined {
  const target = unwrap(node);
  if (type.role === "optional") {
    return lowerOptional(scope, target, type);
  }
  if (isObjectLiteralExpression(target)) {
    return lowerRecord(scope, target, type);
  }
  return isCallExpression(target) ? lowerResultCall(scope, target, type) : undefined;
}

/** Lowers `node` for a place of the given type, which also types literals. */
export function lowerAs(scope: FunctionScope, node: Node, type: CType): string {
  const target = unwrap(node);
  if (isConditionalExpression(target)) {
    const condition = lowerCondition(scope, target.condition);
    const whenTrue = lowerAs(scope, target.whenTrue, type);
    return `(${condition} ? ${whenTrue} : ${lowerAs(scope, target.whenFalse, type)})`;
  }
  const struct = type.kind === "struct" ? lowerStruct(scope, node, type) : undefined;
  return struct ?? coerce(scope, node, lowerExpression(scope, node), type);
}

const EXPRESSIONS: NodeHandlers<FunctionScope, Expr> = {
  [SyntaxKind.Identifier]: handle(isIdentifier, lowerIdentifier),
  [SyntaxKind.PropertyAccessExpression]: handle(isPropertyAccessExpression, lowerProperty),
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
