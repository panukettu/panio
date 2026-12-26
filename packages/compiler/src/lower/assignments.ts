import {
  type BinaryExpression,
  type ElementAccessExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
  isElementAccessExpression,
  isIdentifier,
  isPostfixUnaryExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
} from "typescript/ast";

import { resolveRef } from "../analysis/refs.ts";
import { containsAwait, containsCall, unwrap } from "../ast.ts";
import { declare } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { CType, Expr, FunctionScope } from "../types.ts";
import { elementTarget } from "./arrays.ts";
import { combineNumbers, lowerAs, lowerExpression } from "./expressions.ts";
import { checkOperandOrder } from "./order.ts";
import { isUnshared } from "./sharing.ts";
import { INVALID, coerce, constantExpr, fail, group, localName } from "./values.ts";

/** Something that can be assigned. */
interface Place {
  readonly type: CType;
  readonly store: (value: string) => string;
  /** The current value; read like any expression when absent. */
  readonly current?: Expr;
  /** Whether `store` can skip the value. */
  readonly isConditional?: boolean;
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

function statePlace(scope: FunctionScope, name: string): Place | undefined {
  const { model, watched } = scope.codegen;
  const field = model.state.get(name);
  return (
    field && {
      type: field.type,
      store: (value) =>
        watched.has(name)
          ? `state_set_${field.cName}(${value})`
          : `g_state.${field.cName} = ${value}`,
    }
  );
}

function memberPlace(scope: FunctionScope, target: Node): Place | undefined {
  let root = target;
  while (isPropertyAccessExpression(root)) {
    root = unwrap(root.expression);
  }
  const binding = isIdentifier(root)
    ? resolveBinding(scope.codegen.analysis.project, root)
    : undefined;
  if (binding?.kind !== "declaration" || !isUnshared(scope, binding.node)) {
    return undefined;
  }
  const { code, type } = lowerExpression(scope, target);
  return { type, store: (value) => `${code} = ${value}` };
}

function localPlace(scope: FunctionScope, target: Node): Place | undefined {
  const { project } = scope.codegen.analysis;
  const binding = isIdentifier(target) ? resolveBinding(project, target) : undefined;
  const local = binding?.kind === "declaration" ? scope.locals.get(binding.node) : undefined;
  return local && { type: local.type, store: (value) => `${local.code} = ${value}` };
}

/** Outside the array, JavaScript would grow it; the device leaves it alone. */
function elementPlace(scope: FunctionScope, node: ElementAccessExpression): Place | undefined {
  const slot = elementTarget(scope, node);
  if (slot === undefined) {
    return undefined;
  }
  const { array, index, isInside } = slot;
  const current = { code: `${array.code}[${index}]`, type: array.element };
  return {
    type: array.element,
    current,
    isConditional: isInside !== undefined,
    store: (value) =>
      `${isInside === undefined ? "" : `if (${isInside}) `}${current.code} = ${value}`,
  };
}

/** The right side of an assignment runs even if there is nowhere to store its value. */
function evaluateFirst(scope: FunctionScope, place: Place, value: Expr, source: Node): Expr {
  const isSkipped = place.isConditional === true && value.constant === undefined;
  if (!isSkipped || value === INVALID || !containsCall(source)) {
    return value;
  }
  const code = localName(scope, "value");
  scope.lines.push(`${declare(value.type, code)} = ${value.code};`);
  return { code, type: value.type };
}

function isArrayLength({ codegen }: FunctionScope, node: Node): boolean {
  return (
    isPropertyAccessExpression(node) &&
    node.name.text === "length" &&
    resolveRef(codegen.analysis, node.expression)?.kind === "array"
  );
}

function namedPlace(scope: FunctionScope, target: Node): Place | undefined {
  const ref = resolveRef(scope.codegen.analysis, target);
  if (ref?.kind === "stateField") {
    return statePlace(scope, ref.name);
  }
  const isMember = ref === undefined && isPropertyAccessExpression(target);
  return isMember ? memberPlace(scope, target) : localPlace(scope, target);
}

function placeOf(scope: FunctionScope, node: Node): Place | undefined {
  const target = unwrap(node);
  if (isElementAccessExpression(target)) {
    return elementPlace(scope, target);
  }
  const place = isArrayLength(scope, target) ? undefined : namedPlace(scope, target);
  if (place === undefined) {
    const message = isArrayLength(scope, target)
      ? "the length of an array cannot change yet"
      : "only `let` variables, `program.state` fields, array elements and fields of unshared local structs can be assigned";
    fail(scope, node, message);
  }
  return place;
}

function update(scope: FunctionScope, target: Node, operator: SyntaxKind, source?: Node): void {
  const place = placeOf(scope, target);
  if (place === undefined) {
    return;
  }
  const left = place.current ?? lowerExpression(scope, target);
  const right = source
    ? evaluateFirst(scope, place, lowerExpression(scope, source), source)
    : constantExpr(scope, 1);
  const result = combineNumbers(scope, target, operator, { left, right });
  if (result !== INVALID) {
    scope.lines.push(`${place.store(coerce(scope, target, result, place.type))};`);
  }
}

function assign(scope: FunctionScope, { left, right }: BinaryExpression): void {
  const place = placeOf(scope, left);
  if (place === undefined) {
    return;
  }
  if (place.isConditional === true && containsAwait(right)) {
    const message =
      "the index is computed before this `await`; store the awaited value in a `const` first";
    scope.codegen.analysis.reporter.error(right, "AWAIT_POSITION", message);
    return;
  }
  const value = { code: lowerAs(scope, right, place.type), type: place.type };
  scope.lines.push(`${place.store(evaluateFirst(scope, place, value, right).code)};`);
}

function lowerAssignment(scope: FunctionScope, node: BinaryExpression): boolean {
  const { kind } = node.operatorToken;
  const operator = COMPOUND[kind];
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

/** Lowers an expression whose value is not used. */
export function lowerEffect(scope: FunctionScope, node: Node): void {
  const target = unwrap(node);
  const isDone = isBinaryExpression(target)
    ? lowerAssignment(scope, target)
    : lowerStep(scope, target);
  if (isDone) {
    return;
  }
  const { code, type } = lowerExpression(scope, target);
  if (code !== "") {
    scope.lines.push(type.kind === "void" ? `${code};` : `(void)${group(code)};`);
  }
}
