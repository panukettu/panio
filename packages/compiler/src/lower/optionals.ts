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
} from "typescript/ast";

import { arrayCallAt } from "../analysis/callbacks.ts";
import { evaluate } from "../analysis/constants.ts";
import { resolveRef } from "../analysis/refs.ts";
import { isOptionalChain, unwrap } from "../ast.ts";
import {
  bare,
  cIdentifier,
  isMaybe,
  isNumeric,
  isOptional,
  optionalPlace,
  valueType,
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
} from "../types.ts";
import { elementAt } from "./elements.ts";
import { lowerAs, lowerExpression, memberType } from "./expressions.ts";
import { outcomeOf, returnsOptional } from "./methods.ts";
import { commonNumber } from "./numbers.ts";
import { isUndefined } from "./presence.ts";
import { fits } from "./sizes.ts";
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
function returnsWhole(scope: FunctionScope, node: Node): boolean {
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

/** Whether reading `node` needs a check first, judged without lowering it. */
export function mayBeMissing(scope: FunctionScope, node: Node): boolean {
  const target = unwrap(node);
  const isAccess = isElementAccessExpression(target) || isOptionalChain(target);
  const isCall = returnsOptional(scope, target) || returnsWhole(scope, target);
  return isAccess || isCall || optionalLocal(scope, target) !== undefined;
}

function optionalPart(code: string, type: StructType): OptionalExpr {
  const value = { code: `${code}.value`, type: valueType(optionalPlace(type)) };
  return { isPresent: `${code}.some`, value };
}

/** `a?.b`, where a missing `a` makes the whole chain missing. */
function chainPart(scope: FunctionScope, node: PropertyAccessExpression): OptionalExpr {
  const owner = optionalValue(scope, node.expression);
  const type = memberType(owner.value.type, node.name.text);
  if (type === undefined || isOptional(type)) {
    const message = `\`${node.name.text}\` is not a plain field of a struct`;
    return owner.value === INVALID ? owner : { value: fail(scope, node, message) };
  }
  const code = `${owner.value.code}.${cIdentifier(node.name.text)}`;
  return { ...owner, value: { code, type } };
}

/** Any expression as a value that may be missing; one that never is has no condition. */
export function optionalValue(scope: FunctionScope, node: Node): OptionalExpr {
  const target = unwrap(node);
  const constant = evaluate(scope.codegen.analysis, target);
  if (constant !== undefined) {
    return { value: constantExpr(scope, constant) };
  }
  if (isElementAccessExpression(target)) {
    return elementAt(scope, target) ?? { value: INVALID };
  }
  if (isPropertyAccessExpression(target) && isOptionalChain(target)) {
    return chainPart(scope, target);
  }
  return returnsOptional(scope, target) ? outcomeOf(scope, target) : wholeValue(scope, target);
}

/** A variable is already stored; anything else is evaluated once. */
function wholeValue(scope: FunctionScope, node: Node): OptionalExpr {
  const local = optionalLocal(scope, node);
  return isOptional(local?.type)
    ? optionalPart(local.code, local.type)
    : evaluatedOnce(scope, lowerExpression(scope, node));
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
function isAsserted(node: Node): boolean {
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
  return { ...value, code: `(${isPresent} ? ${value.code} : ${zeroOf(value.type)})` };
}

export function failMissing(scope: FunctionScope, node: Node): Expr {
  const text = node.getText();
  return fail(scope, node, `\`${text}\` may be \`undefined\`; use \`${text} ?? ...\` or check it`);
}

/** The operands of `a ?? b ?? c`, which groups to the left but means the same either way. */
function nullishOperands(node: Node): readonly Node[] {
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

/** A constant takes the size of a smaller other side if it can: `xs[i] ?? 0` stays a `u8`. */
function chosenType(value: Expr, other: Expr): CType {
  const { type } = value;
  if (type.kind !== "scalar" || !isNumeric(type) || !isNumeric(other.type)) {
    return type;
  }
  return other.constant !== undefined && fits(other, type) && type.name !== "i32"
    ? bare(type)
    : commonNumber([value, other]);
}

/** The last operand; it takes the type of the values before it, which also types literals. */
function lowerFallback(scope: FunctionScope, node: Node, type: CType): Expr {
  return isNumeric(type)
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
    return emptyOptional(type);
  }
  const { isPresent, value } = optionalValue(scope, node);
  if (value === INVALID) {
    return emptyOptional(type);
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
