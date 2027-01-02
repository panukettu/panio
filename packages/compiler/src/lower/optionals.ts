import {
  type BinaryExpression,
  type ElementAccessExpression,
  type Node,
  SyntaxKind,
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isNonNullExpression,
  isParenthesizedExpression,
  isVoidExpression,
} from "tsrs/ast";

import { arrayCallAt } from "../analysis/callbacks.ts";
import { evaluate, isPure, typedArrayBytes } from "../analysis/constants.ts";
import { isHeldRead } from "../analysis/held.ts";
import { accessKey, isArrayOwner, recordProperty, resolveRef } from "../analysis/refs.ts";
import { type MemberNode, isComma, isMemberNode, isOptionalChain, unwrap } from "../ast.ts";
import {
  BOOL,
  bare,
  countsUsers,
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
import { lowerEffect } from "./assignments.ts";
import { hasSpread } from "./devices.ts";
import { byteLengthFrom, elementAt, lengthOf } from "./elements.ts";
import {
  isWholeArray,
  lowerAs,
  lowerExpression,
  lowerField,
  lowerRead,
  memberType,
  memberValue,
} from "./expressions.ts";
import { isLookup, lookUp } from "./http.ts";
import { keepArray, putValue, statementVariable } from "./managed.ts";
import { outcomeOf, returnsOptional } from "./methods.ts";
import { commonNumber } from "./numbers.ts";
import { isUndefined } from "./presence.ts";
import { fits } from "./sizes.ts";
import { isOptionalStringCall, lowerOptionalStringCall } from "./strings.ts";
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
  ungroup,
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

/** Whether `reduce` or `reduceRight` collects a value that can be `undefined`. */
function reducesToOptional({ codegen }: FunctionScope, node: Node): boolean {
  const { project } = codegen.analysis;
  const method = arrayCallAt(project, node)?.method;
  const isReduce = method === "reduce" || method === "reduceRight";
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

function isAbsentField(
  { codegen }: FunctionScope,
  owner: StructType,
  key: string,
  node: Node,
): boolean {
  return (
    memberType(owner, key) === undefined &&
    codegen.analysis.project.facts.ofNode.get(unwrap(node))?.kind === "void"
  );
}

/**
 * Whether `node` reads a field that its object can lack. After a check, the type of `node` itself does
 * not tell that any more.
 */
export function isOptionalField(scope: FunctionScope, node: Node): boolean {
  const { codegen } = scope;
  const key = accessKey(codegen.analysis, node);
  if (key === undefined || !isMemberNode(node)) {
    return false;
  }
  const { ofNode } = codegen.analysis.project.facts;
  const fact = ofNode.get(unwrap(node.expression));
  const owner = isOptional(fact) ? optionalPlace(fact) : fact;
  if (owner?.kind !== "struct") {
    return false;
  }
  return (
    isOptional(memberType(owner, key)) ||
    isPartialOptionalField(owner, key, ofNode.get(unwrap(node))) ||
    isAbsentField(scope, owner, key, node)
  );
}

function isOptionalAccess(scope: FunctionScope, target: Node): boolean {
  const isArrayIndex =
    isElementAccessExpression(target) && accessKey(scope.codegen.analysis, target) === undefined;
  return isArrayIndex || isOptionalChain(target) || isOptionalField(scope, target);
}

function isOptionalCall(scope: FunctionScope, target: Node): boolean {
  return (
    returnsOptional(scope, target) ||
    returnsWhole(scope, target) ||
    isLookup(scope.codegen.analysis, target) ||
    isOptionalStringCall(scope, target)
  );
}

/** Whether reading `node` needs a check first, judged without lowering it. */
export function mayBeMissing(scope: FunctionScope, node: Node): boolean {
  const target = unwrap(node);
  if (isComma(target)) {
    return mayBeMissing(scope, target.right);
  }
  if (isVoidExpression(target) || isUndefined(scope, target)) {
    return true;
  }
  return (
    isOptionalAccess(scope, target) ||
    isOptionalCall(scope, target) ||
    optionalLocal(scope, target) !== undefined
  );
}

function heldPart(code: string, type: StructType): Expr {
  return { code: `${code}.value`, type: valueType(optionalPlace(type)) };
}

function optionalPart(code: string, type: StructType): OptionalExpr {
  return { isPresent: `${code}.some`, value: heldPart(code, type) };
}

const PLACE = /^(?:f->)?[\w.]+$/u;

function failHeldArray(scope: FunctionScope, node: Node): OptionalExpr {
  const message =
    "an array held by another value needs a heap. Set `memory.heap` in panio.config.ts";
  scope.codegen.analysis.reporter.error(node, "DYNAMIC_ALLOC", message);
  return { value: INVALID };
}

function fieldPart(scope: FunctionScope, node: Node, field: Expr): OptionalExpr {
  if (
    scope.codegen.analysis.heap === undefined &&
    isOptional(field.type) &&
    headerElement(optionalPlace(field.type)) !== undefined
  ) {
    return failHeldArray(scope, node);
  }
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

function lowerOptionalField(scope: FunctionScope, node: MemberNode, key: string): OptionalExpr {
  const { analysis } = scope.codegen;
  const known = memberValue(scope, resolveRef(analysis, node));
  if (known !== undefined) {
    return fieldPart(scope, node, known);
  }
  const owner = lowerExpression(scope, node.expression);
  if (owner.type.kind === "struct" && isAbsentField(scope, owner.type, key, node)) {
    if (!isPure(analysis, node.expression)) {
      scope.lines.push(`(void)${owner.code};`);
    }
    return MISSING;
  }
  const partial = optionalUnionField(scope, owner, key, node.expression, node);
  return partial ?? fieldPart(scope, node, lowerField(scope, node, key, owner));
}

function optionalField(scope: FunctionScope, node: MemberNode, key: string): OptionalExpr {
  const { analysis } = scope.codegen;
  const owner = resolveRef(analysis, node.expression);
  if (owner?.kind !== "record" || hasSpread(owner.node)) {
    return lowerOptionalField(scope, node, key);
  }
  const fact = analysis.project.facts.ofNode.get(unwrap(node.expression));
  const type = fact?.kind === "struct" ? memberType(fact, key) : undefined;
  const value = recordProperty(owner.node, key, analysis);
  return namedField(scope, value, isOptional(type) ? optionalPlace(type) : (type ?? VOID));
}

/** Where the struct is that gets another field, also if it is inside of optional ones. */
export function ownerPlace(scope: FunctionScope, node: Node): Expr {
  const target = unwrap(node);
  const key = accessKey(scope.codegen.analysis, target);
  if (key === undefined || !isMemberNode(target)) {
    return lowerExpression(scope, target);
  }
  const { code, type } = lowerField(scope, target, key, ownerPlace(scope, target.expression));
  return isOptional(type) ? heldPart(code, type) : { code, type };
}

/** The array that a chain leads to, for as long as the statement needs it. */
function chainArray(
  scope: FunctionScope,
  { expression }: MemberNode,
  { isPresent = "true", value }: OptionalExpr,
): { readonly array: ArrayParam; readonly isPresent: string } | undefined {
  const element = headerElement(value.type);
  if (element === undefined) {
    return undefined;
  }
  const { type } = value;
  const { code, store } = keepArray(scope, { node: expression, type, value: value.code });
  const isHeap = scope.codegen.analysis.heap !== undefined;
  const flags = { isReadonly: true, isHeap, isObserved: false };
  return {
    array: { ...flags, name: expression.getText(), element, storage: "param", code },
    isPresent: `(${isPresent} && (${store}, true))`,
  };
}

function guardedElement(
  scope: FunctionScope,
  node: ElementAccessExpression,
  ownerPresent: string,
  captured: Captured<OptionalExpr>,
): OptionalExpr {
  const { value, isPresent: elementPresent } = captured.value;
  if (value === INVALID) {
    return { value: INVALID };
  }
  const isPresent = temporary(scope, "present", BOOL);
  const code = statementVariable(scope, "element", value.type);
  const isCounted = countsUsers(scope.codegen.analysis, value.type);
  const reset = isCounted ? [] : [`${code} = ${zeroOf(scope.codegen, value.type)};`];
  const assign = `${putValue(scope.codegen, code, { node, type: value.type, value: value.code })};`;
  scope.lines.push(
    `${isPresent} = false;`,
    ...reset,
    `if (${ungroup(ownerPresent)}) {`,
    ...captured.setup,
    `${isPresent} = ${elementPresent ?? "true"};`,
    `if (${isPresent}) {`,
    assign,
    "}",
    "}",
    `(void)${code};`,
  );
  return { isPresent, value: { code, type: value.type } };
}

/** `a?.[i]` */
function chainElement(scope: FunctionScope, node: ElementAccessExpression): OptionalExpr {
  const owner = chainArray(scope, node, optionalValue(scope, node.expression));
  if (owner === undefined) {
    return elementAt(scope, node) ?? { value: INVALID };
  }
  const captured = capture(scope, () => elementAt(scope, node, owner.array));
  if (captured.value === undefined) {
    return { value: INVALID };
  }
  if (captured.setup.length === 0) {
    return {
      ...captured.value,
      isPresent: `(${owner.isPresent} && ${captured.value.isPresent ?? "true"})`,
    };
  }
  return guardedElement(scope, node, owner.isPresent, {
    setup: captured.setup,
    value: captured.value,
  });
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
  node: MemberNode,
  key: string,
  owner: OptionalExpr,
): OptionalExpr {
  const partial = optionalUnionField(scope, owner.value, key, node.expression, node);
  if (partial !== undefined) {
    return partial;
  }
  const field = fieldOf(scope, owner.value, key, node.expression, node);
  if (field === undefined) {
    const message = `\`${key}\` is not a plain field of a struct`;
    return owner.value === INVALID ? owner : { value: fail(scope, node, message) };
  }
  return fieldPart(scope, node, field);
}

function chainArrayLength(
  scope: FunctionScope,
  node: MemberNode,
  owner: OptionalExpr,
  bytes: number | undefined,
): OptionalExpr | undefined {
  const array = chainArray(scope, node, owner);
  if (array === undefined) {
    return undefined;
  }
  const length: Expr = { code: lengthOf(array.array), type: U16 };
  const value = bytes === undefined ? length : byteLengthFrom(scope, length, bytes);
  return { isPresent: array.isPresent, value };
}

function chainArrayMember(
  scope: FunctionScope,
  node: MemberNode,
  key: string,
  owner: OptionalExpr,
): OptionalExpr | undefined {
  if (key === "length") {
    return chainArrayLength(scope, node, owner, undefined);
  }
  const bytes = typedArrayBytes(scope.codegen.analysis, node.expression);
  if (bytes === undefined) {
    return undefined;
  }
  if (key === "byteLength") {
    return chainArrayLength(scope, node, owner, bytes);
  }
  if (key !== "BYTES_PER_ELEMENT") {
    return undefined;
  }
  return owner.value === INVALID
    ? owner
    : combineOptional(owner.isPresent, { value: constantExpr(scope, bytes) });
}

/** `a?.b`, where a missing `a` makes the whole chain missing. */
function chainPart(scope: FunctionScope, node: MemberNode, key: string): OptionalExpr {
  const owner = optionalValue(scope, node.expression);
  return (
    chainArrayMember(scope, node, key, owner) ??
    combineOptional(owner.isPresent, chainMember(scope, node, key, owner))
  );
}

function optionalMember(
  scope: FunctionScope,
  node: MemberNode,
  key: string,
): OptionalExpr | undefined {
  if (isOptionalChain(node)) {
    return chainPart(scope, node, key);
  }
  return isOptionalField(scope, node) ? optionalField(scope, node, key) : undefined;
}

function elementValue(scope: FunctionScope, node: ElementAccessExpression): OptionalExpr {
  if (!isArrayOwner(scope.codegen.analysis, node.expression)) {
    const message = "bracket property keys must be compile-time constant strings or integers";
    return { value: fail(scope, node, message) };
  }
  return isOptionalChain(node)
    ? chainElement(scope, node)
    : (elementAt(scope, node) ?? { value: INVALID });
}

function optionalCall(scope: FunctionScope, target: Node): OptionalExpr | undefined {
  if (isLookup(scope.codegen.analysis, target)) {
    return lookUp(scope, target);
  }
  if (isOptionalStringCall(scope, target)) {
    return lowerOptionalStringCall(scope, target);
  }
  return returnsOptional(scope, target) ? outcomeOf(scope, target) : undefined;
}

const MISSING: OptionalExpr = { isPresent: "false", value: { code: "0", type: VOID } };

function resolvedOptional(scope: FunctionScope, node: Node, target: Node): OptionalExpr {
  const { analysis } = scope.codegen;
  const constant = evaluate(analysis, target);
  if (constant !== undefined) {
    return { value: constantExpr(scope, constant, node) };
  }
  const key = accessKey(analysis, target);
  if (key !== undefined && isMemberNode(target)) {
    return optionalMember(scope, target, key) ?? wholeValue(scope, target);
  }
  if (isElementAccessExpression(target)) {
    return elementValue(scope, target);
  }
  return optionalCall(scope, target) ?? wholeValue(scope, target);
}

/** Any expression as a value that may be missing; one that never is has no condition. */
export function optionalValue(scope: FunctionScope, node: Node): OptionalExpr {
  const target = unwrap(node);
  if (isUndefined(scope, target)) {
    return MISSING;
  }
  if (isComma(target)) {
    if (isWholeArray(scope.codegen.analysis, target.right)) {
      return { value: fail(scope, target, "a comma expression cannot evaluate to a whole array") };
    }
    lowerEffect(scope, target.left);
    return optionalValue(scope, target.right);
  }
  if (isVoidExpression(target)) {
    lowerEffect(scope, target.expression);
    return MISSING;
  }
  return resolvedOptional(scope, node, target);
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
  if (first.isPresent === "false") {
    return rest.length === 0 ? lowerExpression(scope, next) : lowerFirstPresent(scope, next, rest);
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
  if (isPresent === "false") {
    return lowerFirstMaybe(scope, others, type);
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
