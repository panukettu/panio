import {
  type BinaryExpression,
  type ElementAccessExpression,
  type Identifier,
  type Node,
  type PropertyAccessExpression,
  SyntaxKind,
  isBinaryExpression,
  isElementAccessExpression,
  isIdentifier,
  isPostfixUnaryExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isExpression,
} from "typescript/ast";

import { arraySource, assignedLength } from "../analysis/arrays.ts";
import { evaluate } from "../analysis/constants.ts";
import { isHeldRead } from "../analysis/held.ts";
import { assignedPointer, replacedArray, resolveRef } from "../analysis/refs.ts";
import { containsAwait, containsCall, descendants, unwrap } from "../ast.ts";
import { cIdentifier, valueType, isScalar, isString } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { CType, Expr, FunctionScope, UnionShape } from "../types.ts";
import { arrayView, elementTarget } from "./elements.ts";
import {
  combineNumbers,
  lowerAs,
  lowerCondition,
  lowerExpression,
  lowerField,
} from "./expressions.ts";
import { clear } from "./growth.ts";
import { putValue } from "./managed.ts";
import { outcomeOf, returnsOptional } from "./methods.ts";
import { ownerPlace } from "./optionals.ts";
import { checkOperandOrder } from "./order.ts";
import { assignPointer } from "./pointers.ts";
import { lowerArrayEffect, replaceArray } from "./results.ts";
import { isUnshared } from "./sharing.ts";
import { buildText, resumeText, storedParts, textParts, valuePart } from "./text.ts";
import {
  INVALID,
  capture,
  coerce,
  constantExpr,
  fail,
  group,
  temporary,
  ungroup,
} from "./values.ts";

/** Something that can be assigned. */
interface Place {
  readonly type: CType;
  /** The statement that stores a value. */
  readonly store: (value: string) => string;
  /** The current value; read like any expression when absent. */
  readonly current?: Expr;
  readonly isInside?: string;
  /** The C variable, if it is one of the function. */
  readonly variable?: string;
}

const COMPOUND: Partial<Record<SyntaxKind, SyntaxKind>> = {
  [SyntaxKind.PlusEqualsToken]: SyntaxKind.PlusToken,
  [SyntaxKind.MinusEqualsToken]: SyntaxKind.MinusToken,
  [SyntaxKind.AsteriskEqualsToken]: SyntaxKind.AsteriskToken,
  [SyntaxKind.SlashEqualsToken]: SyntaxKind.SlashToken,
  [SyntaxKind.PercentEqualsToken]: SyntaxKind.PercentToken,
  [SyntaxKind.AsteriskAsteriskEqualsToken]: SyntaxKind.AsteriskAsteriskToken,
  [SyntaxKind.AmpersandEqualsToken]: SyntaxKind.AmpersandToken,
  [SyntaxKind.BarEqualsToken]: SyntaxKind.BarToken,
  [SyntaxKind.CaretEqualsToken]: SyntaxKind.CaretToken,
  [SyntaxKind.LessThanLessThanEqualsToken]: SyntaxKind.LessThanLessThanToken,
  [SyntaxKind.GreaterThanGreaterThanEqualsToken]: SyntaxKind.GreaterThanGreaterThanToken,
  [SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken]:
    SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
};

const STEPS: Partial<Record<SyntaxKind, SyntaxKind>> = {
  [SyntaxKind.PlusPlusToken]: SyntaxKind.PlusToken,
  [SyntaxKind.MinusMinusToken]: SyntaxKind.MinusToken,
};

function statePlace(scope: FunctionScope, node: Node, name: string): Place | undefined {
  const { model, watched, conditions } = scope.codegen;
  const field = model.state.get(name);
  if (field?.kind !== "scalar") {
    return undefined;
  }
  const { cName, type } = field;
  const store = (value: string): string =>
    watched.has(name) || conditions.sharedFields.has(name) || model.persist.has(name)
      ? `state_set_${cName}(${value});`
      : `${putValue(scope.codegen, `g_state.${cName}`, { node, type, value })};`;
  return { type, store };
}

function isPrivateMember(scope: FunctionScope, target: PropertyAccessExpression): boolean {
  let root: Node = target;
  while (isPropertyAccessExpression(root)) {
    root = unwrap(root.expression);
  }
  const binding = isIdentifier(root)
    ? resolveBinding(scope.codegen.analysis.project, root)
    : undefined;
  return binding?.kind === "declaration" && isUnshared(scope, binding.node);
}

function isUnionTag(union: UnionShape, name: string): boolean {
  return union.tag !== undefined && cIdentifier(name) === union.tag;
}

function isUnwritableUnionField(
  { codegen }: FunctionScope,
  target: PropertyAccessExpression,
  owner: Expr,
): boolean {
  const union = owner.type.kind === "struct" ? owner.type.union : undefined;
  if (union === undefined) {
    return false;
  }
  const fact = codegen.analysis.project.facts.ofNode.get(unwrap(target.expression));
  const narrowed = fact?.kind === "struct" && fact.union === undefined;
  return !narrowed || isUnionTag(union, target.name.text);
}

function memberPlace(
  scope: FunctionScope,
  target: PropertyAccessExpression,
): Place | string | undefined {
  if (!isPrivateMember(scope, target)) {
    return undefined;
  }
  const owner = ownerPlace(scope, target.expression);
  if (isUnwritableUnionField(scope, target, owner)) {
    return "replace the whole union value with a new object instead of assigning this field";
  }
  const { code, type } = lowerField(scope, target, owner);
  return { type, store: storeIn(scope, target, { code, type }) };
}

function localPlace(scope: FunctionScope, target: Node): Place | undefined {
  const { project } = scope.codegen.analysis;
  const binding = isIdentifier(target) ? resolveBinding(project, target) : undefined;
  const local = binding?.kind === "declaration" ? scope.locals.get(binding.node) : undefined;
  return local && { type: local.type, store: storeIn(scope, target, local), variable: local.code };
}

function storeIn(
  { codegen }: FunctionScope,
  node: Node,
  { code, type }: Expr,
): (value: string) => string {
  return (value) => `${putValue(codegen, code, { node, type, value })};`;
}

/** Outside the array, JavaScript would grow it; the device leaves it alone. */
function elementPlace(scope: FunctionScope, node: ElementAccessExpression): Place | undefined {
  const target = elementTarget(scope, node);
  if (target === undefined) {
    return undefined;
  }
  const { type, code, isInside, mark } = target;
  const store = (value: string): string => {
    const stored = putValue(scope.codegen, code, { node, type, value });
    return `${stored};${mark && ` ${mark};`}`;
  };
  const current = { code, type: valueType(type) };
  return { type, current, store, ...(isInside !== undefined && { isInside }) };
}

function store(
  scope: FunctionScope,
  place: Place,
  value: string,
  setup: readonly string[] = [],
): void {
  const { isInside } = place;
  const lines = [...setup, place.store(value)];
  scope.lines.push(...(isInside === undefined ? lines : [`if (${isInside}) {`, ...lines, "}"]));
}

/** The right side of an assignment runs even if there is nowhere to store its value. */
function evaluateFirst(scope: FunctionScope, place: Place, value: Expr, source: Node): Expr {
  const isSkipped = place.isInside !== undefined && value.constant === undefined;
  if (!isSkipped || value === INVALID || !containsCall(source)) {
    return value;
  }
  const code = temporary(scope, "value", valueType(value.type));
  scope.lines.push(`${code} = ${value.code};`);
  return { code, type: value.type };
}

/** Why an assignment to an array, or to its length, cannot be compiled. */
function arrayProblem({ codegen }: FunctionScope, node: Node): string | undefined {
  if (isExpression(node) && isHeldRead(codegen.analysis, node)) {
    return undefined;
  }
  if (arraySource(resolveRef(codegen.analysis, node)) !== undefined) {
    return codegen.analysis.heap === undefined
      ? "only `program.state.<field> = ...` can replace a whole array"
      : "only a `let` or a field of `program.state` can get another array";
  }
  const isLength = isPropertyAccessExpression(node) && node.name.text === "length";
  return isLength && arraySource(resolveRef(codegen.analysis, node.expression)) !== undefined
    ? "the only length that can be assigned is 0; add elements with `push`"
    : undefined;
}

function namedPlace(scope: FunctionScope, target: Node): Place | string | undefined {
  const { analysis } = scope.codegen;
  const ref = resolveRef(analysis, target);
  if (ref?.kind === "stateField") {
    return statePlace(scope, target, ref.name);
  }
  const isField = ref === undefined || (isExpression(target) && isHeldRead(analysis, target));
  const isMember = isField && isPropertyAccessExpression(target);
  return isMember ? memberPlace(scope, target) : localPlace(scope, target);
}

function placeOf(scope: FunctionScope, node: Node): Place | undefined {
  const target = unwrap(node);
  if (isElementAccessExpression(target)) {
    return elementPlace(scope, target);
  }
  const problem = arrayProblem(scope, target);
  const place = problem ?? namedPlace(scope, target);
  if (place === undefined || typeof place === "string") {
    const message =
      "only `let` variables, `program.state` fields, array elements and fields of unshared local structs can be assigned";
    fail(scope, node, place ?? message);
    return undefined;
  }
  return place;
}

function variableOf({ codegen }: FunctionScope, name: Identifier): Node | undefined {
  const binding = resolveBinding(codegen.analysis.project, name);
  return binding?.kind === "declaration" ? binding.node : undefined;
}

/** Whether `source` can read the variable that `target` is. */
function readsVariable(scope: FunctionScope, target: Identifier, source: Node): boolean {
  const variable = variableOf(scope, target);
  const names = [source, ...descendants(source)].filter(isIdentifier);
  return names.some((name) => variableOf(scope, name) === variable);
}

function appendText(
  scope: FunctionScope,
  place: Place,
  target: Node,
  left: Expr,
  source: Node,
): void {
  const parts =
    place.isInside === undefined ? textParts(scope, source) : storedParts(scope, source);
  const name = unwrap(target);
  const { type, variable } = place;
  const isOwned = isScalar(type, "text") && isIdentifier(name);
  if (variable !== undefined && isOwned && !readsVariable(scope, name, source)) {
    resumeText(scope, source, parts, variable);
    return;
  }
  const first = valuePart(scope, target, left);
  const built = capture(scope, () => buildText(scope, source, [first, ...parts]));
  store(scope, place, coerce(scope, target, built.value, place.type), built.setup);
}

function update(scope: FunctionScope, target: Node, operator: SyntaxKind, source?: Node): void {
  const place = placeOf(scope, target);
  if (place === undefined) {
    return;
  }
  const left = place.current ?? lowerExpression(scope, target);
  if (source !== undefined && isString(left.type)) {
    appendText(scope, place, target, left, source);
    return;
  }
  const right = source
    ? evaluateFirst(scope, place, lowerExpression(scope, source), source)
    : constantExpr(scope, 1);
  const result = combineNumbers(scope, target, operator, { left, right });
  if (result !== INVALID) {
    store(scope, place, coerce(scope, target, result, place.type));
  }
}

function assign(scope: FunctionScope, { left, right }: BinaryExpression): void {
  const place = placeOf(scope, left);
  if (place === undefined) {
    return;
  }
  if (place.isInside !== undefined && containsAwait(right)) {
    const message =
      "the index is computed before this `await`; store the awaited value in a `const` first";
    scope.codegen.analysis.reporter.error(right, "AWAIT_POSITION", message);
    return;
  }
  const value = { code: lowerAs(scope, right, place.type), type: place.type };
  store(scope, place, evaluateFirst(scope, place, value, right).code);
}

/** The array that `xs.length = 0` empties. */
function emptiedArray({ codegen }: FunctionScope, node: BinaryExpression): Node | undefined {
  const { analysis } = codegen;
  const isZero =
    node.operatorToken.kind === SyntaxKind.EqualsToken && evaluate(analysis, node.right) === 0;
  return isZero ? assignedLength(analysis, node) : undefined;
}

/** `xs.length = 0`, or another array for a `let` or a state field. */
function lowerArrayAssignment(scope: FunctionScope, node: BinaryExpression): boolean {
  const { analysis } = scope.codegen;
  const emptied = emptiedArray(scope, node);
  const array = emptied && arrayView(scope, emptied);
  const replaced = replacedArray(analysis, node);
  const pointer = assignedPointer(analysis, node);
  if (array !== undefined) {
    clear(scope, array);
  } else if (pointer !== undefined) {
    assignPointer(scope, node, pointer);
  } else if (replaced !== undefined) {
    replaceArray(scope, node.right, replaced);
  }
  return [array, pointer, replaced].some((target) => target !== undefined);
}

function lowerAssignment(scope: FunctionScope, node: BinaryExpression): boolean {
  const { kind } = node.operatorToken;
  const operator = COMPOUND[kind];
  if (lowerArrayAssignment(scope, node)) {
    return true;
  }
  if (kind === SyntaxKind.EqualsToken) {
    assign(scope, node);
  } else if (operator !== undefined) {
    checkOperandOrder(scope, node, [node.left, node.right]);
    update(scope, node.left, operator, node.right);
  }
  return kind === SyntaxKind.EqualsToken || operator !== undefined;
}

function lowerStep(scope: FunctionScope, node: Node): boolean {
  const isUnary = isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node);
  const operator = isUnary ? STEPS[node.operator] : undefined;
  if (isUnary && operator !== undefined) {
    update(scope, node.operand, operator);
  }
  return operator !== undefined;
}

/** `ok && f()` and `ok || f()`, where only the calls count. */
function lowerGuarded(scope: FunctionScope, node: BinaryExpression): boolean {
  const { kind } = node.operatorToken;
  const isAnd = kind === SyntaxKind.AmpersandAmpersandToken;
  if (!isAnd && kind !== SyntaxKind.BarBarToken) {
    return false;
  }
  const test = lowerCondition(scope, node.left);
  const { setup } = capture(scope, () => {
    lowerEffect(scope, node.right);
  });
  scope.lines.push(`if (${isAnd ? ungroup(test) : `!${group(test)}`}) {`, ...setup, "}");
  return true;
}

/** Calls a method such as `pop`, whose result may be missing. */
function lowerOutcome(scope: FunctionScope, node: Node): boolean {
  const isCall = returnsOptional(scope, node);
  const { isPresent, value } = isCall ? outcomeOf(scope, node) : { value: INVALID };
  if (value !== INVALID) {
    scope.lines.push(`(void)${group(isPresent ?? value.code)};`);
  }
  return isCall;
}

/** Lowers an expression whose value is not used. */
export function lowerEffect(scope: FunctionScope, node: Node): void {
  const target = unwrap(node);
  const isDone = isBinaryExpression(target)
    ? lowerAssignment(scope, target) || lowerGuarded(scope, target)
    : lowerStep(scope, target) || lowerOutcome(scope, target) || lowerArrayEffect(scope, target);
  if (isDone) {
    return;
  }
  const { code, type } = lowerExpression(scope, target);
  if (code !== "") {
    scope.lines.push(type.kind === "void" ? `${code};` : `(void)${group(code)};`);
  }
}
