import {
  type BinaryExpression,
  type Node,
  type PropertyAccessExpression,
  SyntaxKind,
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isNonNullExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  type ElementAccessExpression,
} from "tsrs/ast";

import { arrayCallAt } from "../analysis/callbacks.ts";
import { evaluate } from "../analysis/constants.ts";
import { isHeldRead } from "../analysis/held.ts";
import { recordProperty, resolveRef } from "../analysis/refs.ts";
import { isOptionalChain, unwrap } from "../ast.ts";
import {
  bare,
  isMaybe,
  isNumeric,
  isOptional,
  isScalar,
  isString,
  optionalPlace,
  valueType,
  headerElement,
  U16,
  VOID,
} from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type {
  CType,
  Captured,
  Expr,
  FunctionScope,
  Local,
  OptionalExpr,
  StructType,
  ArrayParam,
} from "../types.ts";
import { hasSpread } from "./devices.ts";
import { elementAt, lengthOf } from "./elements.ts";
import {
  lowerAs,
  lowerExpression,
  lowerField,
  lowerRead,
  memberType,
  memberValue,
} from "./expressions.ts";
import { isLookup, lookUp } from "./http.ts";
import { keepArray } from "./managed.ts";
import { outcomeOf, returnsOptional } from "./methods.ts";
import { commonNumber } from "./numbers.ts";
import { isUndefined } from "./presence.ts";
import { fits } from "./sizes.ts";
import { fieldOf, isPartialOptionalField, optionalUnionField } from "./unions.ts";
import {
  INVALID,
  capture,
  chooseCode,
  coerce,
  constantExpr,
  emptyOptional,
  fail,
  plain,
  temporary,
  zeroOf,
} from "./values.ts";

/** The variable that `node` names, if it holds an optional value. */
export function optionalLocal(scope: FunctionScope, node: Node): Local | undefined {
  const target = unwrap(node);
  const binding = isIdentifier(target)
    ? resolveBinding(scope.codegen.analysis.project, target)
    : undefined;
  const local = binding?.kind === "declaration" ? scope.locals.get(binding.node) : undefined;
  return isOptional(local?.type) ? local : undefined;
}

/** Whether `reduce` collects a value that can be `undefined`. */
function reducesToOptional({ codegen }: FunctionScope, node: Node): boolean {
  const { project } = codegen.analysis;
  const isReduce = arrayCallAt(project, node)?.method === "reduce";
  return isReduce && isMaybe(project.facts.ofNode.get(node));
}

/** Whether a call returns a struct that says if there is a value. */
export function returnsWhole(scope: FunctionScope, node: Node): boolean {
  const { analysis } = scope.codegen;
  const call = isAwaitExpression(node) ? unwrap(node.expression) : node;
  const callee = isCallExpression(call) ? resolveRef(analysis, call.expression) : undefined;
  switch (callee?.kind) {
    case "function": {
      return isMaybe(analysis.project.facts.ofFunction.get(callee.node)?.returns);
    }
    case "member": {
      return callee.name === "tryRecv";
    }
    default: {
      return reducesToOptional(scope, node);
    }
  }
}

/**
 * Whether `node` reads a field that its object can lack. After a check, the type of `node` itself does
 * not tell that any more.
 */
export function isOptionalField({ codegen }: FunctionScope, node: Node): boolean {
  if (!isPropertyAccessExpression(node)) {
    return false;
  }
  const { ofNode } = codegen.analysis.project.facts;
  const fact = ofNode.get(unwrap(node.expression));
  const owner = isOptional(fact) ? optionalPlace(fact) : fact;
  if (owner?.kind !== "struct") {
    return false;
  }
  return (
    isOptional(memberType(owner, node.name.text)) ||
    isPartialOptionalField(owner, node.name.text, ofNode.get(unwrap(node)))
  );
}

/** Whether reading `node` needs a check first, judged without lowering it. */
export function mayBeMissing(scope: FunctionScope, node: Node): boolean {
  const target = unwrap(node);
  const isAccess =
    isElementAccessExpression(target) || isOptionalChain(target) || isOptionalField(scope, target);
  const isCall =
    returnsOptional(scope, target) ||
    returnsWhole(scope, target) ||
    isLookup(scope.codegen.analysis, target);
  return isAccess || isCall || optionalLocal(scope, target) !== undefined;
}

function heldPart(code: string, type: StructType): Expr {
  return { code: `${code}.value`, type: valueType(optionalPlace(type)) };
}

function optionalPart(code: string, type: StructType): OptionalExpr {
  return { isPresent: `${code}.some`, value: heldPart(code, type) };
}

const PLACE = /^(?:f->)?[\w.]+$/u;

function fieldPart(scope: FunctionScope, field: Expr): OptionalExpr {
  return isOptional(field.type) && PLACE.test(field.code)
    ? optionalPart(field.code, field.type)
    : evaluatedOnce(scope, field);
}

/** A field of an object that the source only names. */
function namedField(scope: FunctionScope, value: Node | undefined, type: CType): OptionalExpr {
  const isMissing = value === undefined || isUndefined(scope, value);
  return isMissing
    ? { isPresent: "false", value: { code: zeroOf(scope.codegen, type), type } }
    : { value: { code: lowerAs(scope, value, type), type } };
}

function lowerOptionalField(scope: FunctionScope, node: PropertyAccessExpression): OptionalExpr {
  const known = memberValue(scope, resolveRef(scope.codegen.analysis, node));
  if (known !== undefined) {
    return fieldPart(scope, known);
  }
  const owner = lowerExpression(scope, node.expression);
  const partial = optionalUnionField(scope, owner, node.name.text, node.expression, node);
  return partial ?? fieldPart(scope, lowerField(scope, node, owner));
}

function optionalField(scope: FunctionScope, node: PropertyAccessExpression): OptionalExpr {
  const { analysis } = scope.codegen;
  const owner = resolveRef(analysis, node.expression);
  if (owner?.kind !== "record" || hasSpread(owner.node)) {
    return lowerOptionalField(scope, node);
  }
  const fact = analysis.project.facts.ofNode.get(unwrap(node.expression));
  const type = fact?.kind === "struct" ? memberType(fact, node.name.text) : undefined;
  const value = recordProperty(owner.node, node.name.text);
  return namedField(scope, value, isOptional(type) ? optionalPlace(type) : (type ?? VOID));
}

/** Where the struct is that gets another field, also if it is inside of optional ones. */
export function ownerPlace(scope: FunctionScope, node: Node): Expr {
  const target = unwrap(node);
  if (!isPropertyAccessExpression(target)) {
    return lowerExpression(scope, target);
  }
  const { code, type } = lowerField(scope, target, ownerPlace(scope, target.expression));
  return isOptional(type) ? heldPart(code, type) : { code, type };
}

/** The array that a chain leads to, for as long as the statement needs it. */
function chainArray(
  scope: FunctionScope,
  { expression }: ElementAccessExpression | PropertyAccessExpression,
  { isPresent = "true", value }: OptionalExpr,
): { readonly array: ArrayParam; readonly isPresent: string } | undefined {
  const element = headerElement(value.type);
  if (element === undefined) {
    return undefined;
  }
  const { type } = value;
  const { code, store } = keepArray(scope, { node: expression, type, value: value.code });
  const flags = { isReadonly: true, isHeap: true, isObserved: false };
  return {
    array: { ...flags, name: expression.getText(), element, storage: "param", code },
    isPresent: `(${isPresent} && (${store}, true))`,
  };
}

/** `a?.[i]` */
function chainElement(scope: FunctionScope, node: ElementAccessExpression): OptionalExpr {
  const owner = chainArray(scope, node, optionalValue(scope, node.expression));
  if (owner === undefined) {
    return elementAt(scope, node) ?? { value: INVALID };
  }
  const element = elementAt(scope, node, owner.array) ?? { value: INVALID };
  return { ...element, isPresent: `(${owner.isPresent} && ${element.isPresent ?? "true"})` };
}

function combineOptional(
  ownerPresent: string | undefined,
  { isPresent, value }: OptionalExpr,
): OptionalExpr {
  if (value === INVALID) {
    return { value };
  }
  const tests = [ownerPresent, isPresent].filter((test) => test !== undefined);
  const [first] = tests;
  if (first === undefined) {
    return { value };
  }
  return { isPresent: tests.length === 1 ? first : `(${tests.join(" && ")})`, value };
}

function chainMember(
  scope: FunctionScope,
  node: PropertyAccessExpression,
  owner: OptionalExpr,
): OptionalExpr {
  const partial = optionalUnionField(scope, owner.value, node.name.text, node.expression, node);
  if (partial !== undefined) {
    return partial;
  }
  const field = fieldOf(scope, owner.value, node.name.text, node.expression, node);
  if (field === undefined) {
    const message = `\`${node.name.text}\` is not a plain field of a struct`;
    return owner.value === INVALID ? owner : { value: fail(scope, node, message) };
  }
  return fieldPart(scope, field);
}

/** `a?.b`, where a missing `a` makes the whole chain missing. */
function chainPart(scope: FunctionScope, node: PropertyAccessExpression): OptionalExpr {
  const owner = optionalValue(scope, node.expression);
  const array = node.name.text === "length" ? chainArray(scope, node, owner) : undefined;
  if (array !== undefined) {
    return { isPresent: array.isPresent, value: { code: lengthOf(array.array), type: U16 } };
  }
  return combineOptional(owner.isPresent, chainMember(scope, node, owner));
}

function optionalMember(
  scope: FunctionScope,
  node: PropertyAccessExpression,
): OptionalExpr | undefined {
  if (isOptionalChain(node)) {
    return chainPart(scope, node);
  }
  return isOptionalField(scope, node) ? optionalField(scope, node) : undefined;
}

function elementValue(scope: FunctionScope, node: ElementAccessExpression): OptionalExpr {
  return isOptionalChain(node)
    ? chainElement(scope, node)
    : (elementAt(scope, node) ?? { value: INVALID });
}

/** Any expression as a value that may be missing; one that never is has no condition. */
export function optionalValue(scope: FunctionScope, node: Node): OptionalExpr {
  const target = unwrap(node);
  const constant = evaluate(scope.codegen.analysis, target);
  if (constant !== undefined) {
    return { value: constantExpr(scope, constant) };
  }
  if (isElementAccessExpression(target)) {
    return elementValue(scope, target);
  }
  const member = isPropertyAccessExpression(target) ? optionalMember(scope, target) : undefined;
  if (member !== undefined) {
    return member;
  }
  if (isLookup(scope.codegen.analysis, target)) {
    return lookUp(scope, target);
  }
  return returnsOptional(scope, target) ? outcomeOf(scope, target) : wholeValue(scope, target);
}

/** A variable is already stored; anything else is evaluated once. */
function wholeValue(scope: FunctionScope, node: Node): OptionalExpr {
  const local = optionalLocal(scope, node);
  if (isOptional(local?.type)) {
    return optionalPart(local.code, local.type);
  }
  const { analysis } = scope.codegen;
  const isWhole = returnsWhole(scope, node) || isHeldRead(analysis, node);
  return evaluatedOnce(scope, isWhole ? lowerRead(scope, node) : lowerExpression(scope, node));
}

export function evaluatedOnce(scope: FunctionScope, whole: Expr): OptionalExpr {
  if (!isOptional(whole.type)) {
    return { value: whole };
  }
  const name = temporary(scope, "maybe", whole.type);
  const { value } = optionalPart(name, whole.type);
  return { isPresent: `(${name} = ${whole.code}).some`, value };
}

/* ---- Uses ---- */

/** Whether the source says that the value exists: `xs[i]!`. */
export function isAsserted(node: Node): boolean {
  let { parent } = node;
  while (isParenthesizedExpression(parent)) {
    ({ parent } = parent);
  }
  return isNonNullExpression(parent) || isAsExpression(parent);
}

/** Reads a value that TypeScript knows to exist, or that the source asserts to exist. */
export function lowerPresent(scope: FunctionScope, node: Node): Expr {
  const { isPresent, value } = optionalValue(scope, node);
  if (isPresent === undefined || value === INVALID) {
    return value;
  }
  const fact = scope.codegen.analysis.project.facts.ofNode.get(node);
  if (isMaybe(fact) && !isAsserted(node)) {
    return failMissing(scope, node);
  }
  return {
    ...value,
    code: `(${isPresent} ? ${value.code} : ${zeroOf(scope.codegen, value.type)})`,
  };
}

export function failMissing(scope: FunctionScope, node: Node): Expr {
  const text = node.getText();
  return fail(scope, node, `\`${text}\` may be \`undefined\`; use \`${text} ?? ...\` or check it`);
}

/** The operands of `a ?? b ?? c`, which groups to the left but means the same either way. */
export function nullishOperands(node: Node): readonly Node[] {
  const target = unwrap(node);
  return isBinaryExpression(target) &&
    target.operatorToken.kind === SyntaxKind.QuestionQuestionToken
    ? [...nullishOperands(target.left), ...nullishOperands(target.right)]
    : [node];
}

/** The value of `first`, or else `other`. */
function choose(
  scope: FunctionScope,
  { isPresent = "true", value }: OptionalExpr,
  node: Node,
  other: Captured<Expr>,
): Expr {
  const type = chosenType(value, other.value);
  const whenPresent = plain(coerce(scope, node, value, type));
  const whenMissing = { ...other, value: coerce(scope, node, other.value, type) };
  return { code: chooseCode(scope, type, isPresent, whenPresent, whenMissing), type };
}

function fallbackType(type: CType, other: Expr): CType {
  const dynamic = isString(other.type) && other.constant === undefined;
  return isScalar(type, "symbol") && dynamic ? other.type : type;
}

/** A constant takes the size of a smaller other side if it can: `xs[i] ?? 0` stays a `u8`. */
function chosenType(value: Expr, other: Expr): CType {
  const { type } = value;
  if (type.kind !== "scalar" || !isNumeric(type) || !isNumeric(other.type)) {
    return fallbackType(type, other);
  }
  return other.constant !== undefined && fits(other, type) && type.name !== "i32"
    ? bare(type)
    : commonNumber([value, other]);
}

/** The last operand; it takes the type of the values before it, which also types literals. */
function lowerFallback(scope: FunctionScope, node: Node, type: CType): Expr {
  return isNumeric(type) || isScalar(type, "symbol")
    ? lowerExpression(scope, node)
    : { code: lowerAs(scope, node, type), type };
}

function lowerFirstPresent(scope: FunctionScope, node: Node, others: readonly Node[]): Expr {
  const first = optionalValue(scope, node);
  const [next, ...rest] = others;
  if (first.value === INVALID || next === undefined) {
    return first.value;
  }
  const other = capture(scope, () =>
    rest.length === 0
      ? lowerFallback(scope, next, first.value.type)
      : lowerFirstPresent(scope, next, rest),
  );
  return other.value === INVALID ? INVALID : choose(scope, first, next, other);
}

/** The right side of `??` only runs when it is needed. */
export function lowerNullish(scope: FunctionScope, node: BinaryExpression): Expr {
  const [first = node, ...others] = nullishOperands(node);
  return lowerFirstPresent(scope, first, others);
}

function lowerFirstMaybe(
  scope: FunctionScope,
  [node, ...others]: readonly Node[],
  type: StructType,
): string {
  if (node === undefined || isUndefined(scope, node)) {
    return emptyOptional(scope.codegen, type);
  }
  const { isPresent, value } = optionalValue(scope, node);
  if (value === INVALID) {
    return emptyOptional(scope.codegen, type);
  }
  const some = plain(coerce(scope, node, value, type));
  if (isPresent === undefined) {
    return some.value;
  }
  const other = capture(scope, () => lowerFirstMaybe(scope, others, type));
  return chooseCode(scope, type, isPresent, some, other);
}

/** A value for a place that can be empty. */
export function lowerMaybe(scope: FunctionScope, node: Node, type: StructType): string {
  const target = unwrap(node);
  const local = optionalLocal(scope, target);
  const whole = local ?? (returnsWhole(scope, target) ? lowerExpression(scope, target) : undefined);
  if (whole !== undefined) {
    return coerce(scope, node, whole, type);
  }
  return isPlainStruct(scope, target, type)
    ? `(${type.name}){.some = true, .value = ${lowerAs(scope, target, optionalPlace(type))}}`
    : lowerFirstMaybe(scope, nullishOperands(target), type);
}

/** Literals take their type from the place that they are stored in. */
function isPlainStruct({ codegen }: FunctionScope, node: Node, type: StructType): boolean {
  const isLiteral = resolveRef(codegen.analysis, node)?.kind === "record";
  return isLiteral && optionalPlace(type).kind === "struct";
}
