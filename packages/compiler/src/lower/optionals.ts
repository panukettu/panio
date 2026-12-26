import {
  type BinaryExpression,
  type Node,
  type PropertyAccessExpression,
  SyntaxKind,
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isIdentifier,
  isNonNullExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
} from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { resolveRef } from "../analysis/refs.ts";
import { isOptionalChain, unwrap } from "../ast.ts";
import { cIdentifier, declare, intOf, intRange, isNumeric } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type {
  CType,
  Expr,
  FunctionScope,
  Local,
  OptionalExpr,
  StructType,
  TypeFact,
} from "../types.ts";
import { accessedType, elementAt } from "./arrays.ts";
import { lowerAs, lowerExpression, memberType } from "./expressions.ts";
import { commonNumber, variableNumber } from "./numbers.ts";
import { isUndefined } from "./presence.ts";
import { INVALID, cast, coerce, constantExpr, fail, localName, zeroOf } from "./values.ts";

export function isOptional(type: CType | TypeFact | undefined): type is StructType {
  return type?.kind === "struct" && type.role === "optional";
}

/** The variable that `node` names, if it holds an optional value. */
export function optionalLocal(scope: FunctionScope, node: Node): Local | undefined {
  const target = unwrap(node);
  const binding = isIdentifier(target)
    ? resolveBinding(scope.codegen.analysis.project, target)
    : undefined;
  const local = binding?.kind === "declaration" ? scope.locals.get(binding.node) : undefined;
  return isOptional(local?.type) ? local : undefined;
}

function returnsOptional({ codegen: { analysis } }: FunctionScope, node: Node): boolean {
  const call = isAwaitExpression(node) ? unwrap(node.expression) : node;
  const callee = isCallExpression(call) ? resolveRef(analysis, call.expression) : undefined;
  if (callee?.kind === "function") {
    return isOptional(analysis.project.facts.ofFunction.get(callee.node)?.returns);
  }
  return callee?.kind === "member" && callee.name === "tryRecv";
}

/** Whether reading `node` needs a check first, judged without lowering it. */
export function mayBeMissing(scope: FunctionScope, node: Node): boolean {
  const target = unwrap(node);
  const isAccess = isElementAccessExpression(target) || isOptionalChain(target);
  return isAccess || optionalLocal(scope, target) !== undefined || returnsOptional(scope, target);
}

function optionalPart({ code, type }: Local): OptionalExpr {
  const value = memberType(type, "value");
  return value === undefined
    ? { value: INVALID }
    : { isPresent: `${code}.some`, value: { code: `${code}.value`, type: value } };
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
  const local = optionalLocal(scope, target);
  return local === undefined ? evaluatedOnce(scope, target) : optionalPart(local);
}

function evaluatedOnce(scope: FunctionScope, node: Node): OptionalExpr {
  const { code, type } = lowerExpression(scope, node);
  if (!isOptional(type)) {
    return { value: { code, type } };
  }
  const name = localName(scope, "maybe");
  scope.temporaries.push(`${declare(type, name)};`);
  const { value } = optionalPart({ code: name, type });
  return { isPresent: `(${name} = ${code}).some`, value };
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
  if (isOptional(fact) && !isAsserted(node)) {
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

/** The expressions that `node` can evaluate to. */
function outcomes(node: Node): readonly Node[] {
  const target = unwrap(node);
  if (isConditionalExpression(target)) {
    return [target.whenTrue, target.whenFalse].flatMap(outcomes);
  }
  const operands = nullishOperands(target);
  return operands.length === 1 ? [target] : operands.flatMap(outcomes);
}

/** What is known about a value without lowering it; `undefined` when only TypeScript can tell. */
function outcomeOf(scope: FunctionScope, node: Node): Expr | undefined {
  const constant = evaluate(scope.codegen.analysis, node);
  if (constant !== undefined) {
    return constantExpr(scope, constant);
  }
  const local = optionalLocal(scope, node);
  const type = isElementAccessExpression(node)
    ? accessedType(scope, node)
    : local && memberType(local.type, "value");
  return type && { code: "", type };
}

/** The type of an optional value where it exists; `undefined` when only TypeScript can tell. */
export function presentType(scope: FunctionScope, node: Node): CType | undefined {
  const present = outcomes(node).filter((outcome) => !isUndefined(scope, outcome));
  const known = present.map((outcome) => outcomeOf(scope, outcome));
  const values = known.filter((value) => value !== undefined);
  if (values.length < known.length) {
    return undefined;
  }
  const [first] = values;
  const isSame = values.every(({ type }) => type === first?.type);
  return isSame || !values.every(({ type }) => isNumeric(type))
    ? first?.type
    : variableNumber(values);
}

function choose(scope: FunctionScope, first: OptionalExpr, node: Node, other: Expr): Expr {
  const { isPresent = "true", value } = first;
  if (!isNumeric(value.type) || !isNumeric(other.type)) {
    const code = coerce(scope, node, other, value.type);
    return { code: `(${isPresent} ? ${value.code} : ${code})`, type: value.type };
  }
  const isSmall = value.type.kind === "scalar" && fits(other, value.type);
  const type = isSmall ? value.type : commonNumber([value, other]);
  return { code: `(${isPresent} ? ${cast(value, type)} : ${cast(other, type)})`, type };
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
  const other =
    rest.length === 0
      ? lowerFallback(scope, next, first.value.type)
      : lowerFirstPresent(scope, next, rest);
  return other === INVALID ? INVALID : choose(scope, first, next, other);
}

/** The right side of `??` only runs when it is needed. */
export function lowerNullish(scope: FunctionScope, node: BinaryExpression): Expr {
  const [first = node, ...others] = nullishOperands(node);
  return lowerFirstPresent(scope, first, others);
}

/** Whether a constant can take the size of the other side: `xs[i] ?? 0` stays a `u8`. */
function fits({ constant }: Expr, type: CType): boolean {
  const name = intOf(type);
  const [min, max] = name === undefined ? [0, 0] : intRange(name);
  return (
    name !== undefined &&
    typeof constant === "number" &&
    Number.isInteger(constant) &&
    constant >= min &&
    constant <= max
  );
}

function lowerFirstMaybe(
  scope: FunctionScope,
  [node, ...others]: readonly Node[],
  type: StructType,
): string {
  const none = `(${type.name}){.some = false}`;
  if (node === undefined || isUndefined(scope, node)) {
    return none;
  }
  const { isPresent, value } = optionalValue(scope, node);
  const target = memberType(type, "value");
  if (target === undefined || value === INVALID) {
    return none;
  }
  const some = `(${type.name}){.some = true, .value = ${coerce(scope, node, value, target)}}`;
  return isPresent === undefined
    ? some
    : `(${isPresent} ? ${some} : ${lowerFirstMaybe(scope, others, type)})`;
}

/** A value for a place that can be empty. */
export function lowerMaybe(scope: FunctionScope, node: Node, type: StructType): string {
  const local = optionalLocal(scope, node);
  if (local?.type === type) {
    return local.code;
  }
  if (!returnsOptional(scope, unwrap(node))) {
    return lowerFirstMaybe(scope, nullishOperands(node), type);
  }
  const whole = lowerExpression(scope, node);
  const isSame = whole === INVALID || whole.type === type;
  return isSame ? whole.code : fail(scope, node, "both values need the same type").code;
}
