import {
  type BinaryExpression,
  type BindingElement,
  type CallExpression,
  type ElementAccessExpression,
  type Identifier,
  type Node,
  type PrefixUnaryExpression,
  type PropertyAccessExpression,
  SyntaxKind,
  type VariableDeclaration,
  isArrayLiteralExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isSpreadElement,
  isStringLiteral,
  isVariableDeclaration,
} from "typescript/ast";

import { type NodeHandlers, arrayElements, filledArray, handle, isConst, unwrap } from "../ast.ts";
import { intRange, isIntName } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, ArrayNode, Constant, Ref } from "../types.ts";
import {
  declarationRef,
  isAlias,
  isImmutable,
  propertyKey,
  recordProperty,
  resolveRef,
} from "./refs.ts";

/** Array lengths are `uint16_t` and stay positive as `int16_t`, like those of channels. */
export const MAX_ELEMENTS = 32_767;

type NumberOperator = (left: number, right: number) => number;

const NUMBER_OPERATORS: Partial<Record<SyntaxKind, NumberOperator>> = {
  [SyntaxKind.PlusToken]: (left, right) => left + right,
  [SyntaxKind.MinusToken]: (left, right) => left - right,
  [SyntaxKind.AsteriskToken]: (left, right) => left * right,
  [SyntaxKind.SlashToken]: (left, right) => left / right,
  [SyntaxKind.PercentToken]: (left, right) => left % right,
  [SyntaxKind.AsteriskAsteriskToken]: (left, right) => left ** right,
  [SyntaxKind.LessThanLessThanToken]: (left, right) => left << right,
  [SyntaxKind.GreaterThanGreaterThanToken]: (left, right) => left >> right,
  [SyntaxKind.GreaterThanGreaterThanGreaterThanToken]: (left, right) => left >>> right,
  [SyntaxKind.AmpersandToken]: (left, right) => left & right,
  [SyntaxKind.BarToken]: (left, right) => left | right,
  [SyntaxKind.CaretToken]: (left, right) => left ^ right,
};

const NUMBER_PREFIXES: Partial<Record<SyntaxKind, (value: number) => number>> = {
  [SyntaxKind.MinusToken]: (value) => -value,
  [SyntaxKind.PlusToken]: (value) => value,
  [SyntaxKind.TildeToken]: (value) => ~value,
};

const UNIT_HELPERS: Readonly<Record<string, (value: number) => Constant>> = {
  us: (value) => ({ kind: "duration", us: value }),
  ms: (value) => ({ kind: "duration", us: value * 1000 }),
  sec: (value) => ({ kind: "duration", us: value * 1_000_000 }),
  hz: (value) => ({ kind: "frequency", hz: value }),
};

function saturate(helper: string, value: number): Constant | undefined {
  const name = helper.slice(2).toLowerCase();
  if (!helper.startsWith("as") || !isIntName(name)) {
    return undefined;
  }
  const [min, max] = intRange(name);
  return Math.trunc(Math.min(max, Math.max(min, value))) || 0;
}

function evaluateCall(analysis: Analysis, node: CallExpression): Constant | undefined {
  const callee = resolveRef(analysis, node.expression);
  const [argument] = node.arguments;
  if (callee?.kind !== "builtin" || argument === undefined) {
    return undefined;
  }
  const value = evaluate(analysis, argument);
  return typeof value === "number"
    ? (UNIT_HELPERS[callee.name]?.(value) ?? saturate(callee.name, value))
    : undefined;
}

function evaluateBinary(analysis: Analysis, node: BinaryExpression): Constant | undefined {
  const operator = NUMBER_OPERATORS[node.operatorToken.kind];
  if (operator === undefined) {
    return undefined;
  }
  const left = evaluate(analysis, node.left);
  const right = evaluate(analysis, node.right);
  return typeof left === "number" && typeof right === "number" ? operator(left, right) : undefined;
}

function evaluatePrefix(analysis: Analysis, node: PrefixUnaryExpression): Constant | undefined {
  const value = evaluate(analysis, node.operand);
  if (node.operator === SyntaxKind.ExclamationToken && typeof value === "boolean") {
    return !value;
  }
  return typeof value === "number" ? NUMBER_PREFIXES[node.operator]?.(value) : undefined;
}

/** The fixed `length` of an array that `source` names or creates; its elements may have effects. */
function evaluateLength(
  analysis: Analysis,
  array: ArrayNode,
  source: Node | undefined,
  key: string,
): number | undefined {
  if (key !== "length" || analysis.resized.has(array)) {
    return undefined;
  }
  const isNew = source !== undefined && unwrap(source) === array;
  const isPure =
    !isNew || arrayElements(array).every((element) => evaluate(analysis, element) !== undefined);
  return isPure ? arrayLength(analysis, array) : undefined;
}

/** A field destructured from a constant record, or the `length` of an array. */
function evaluateElement(analysis: Analysis, node: BindingElement): Constant | undefined {
  const owner = declarationRef(analysis, node.parent.parent);
  const name = node.propertyName ?? node.name;
  const key = name && propertyKey(name);
  if (owner === undefined || key === undefined || owner.kind === "global") {
    return undefined;
  }
  const source = node.parent.parent;
  return owner.kind === "array" && isVariableDeclaration(source)
    ? evaluateLength(analysis, owner.node, source.initializer, key)
    : evaluateMember(analysis, owner, key);
}

const GLOBAL_NUMBERS = new Map([
  ["Infinity", Number.POSITIVE_INFINITY],
  ["NaN", Number.NaN],
]);

function evaluateIdentifier(analysis: Analysis, node: Identifier): Constant | undefined {
  const binding = resolveBinding(analysis.project, node);
  if (binding?.kind !== "declaration") {
    return binding === undefined ? GLOBAL_NUMBERS.get(node.text) : undefined;
  }
  if (isBindingElement(binding.node)) {
    return evaluateElement(analysis, binding.node);
  }
  return isVariableDeclaration(binding.node) ? evaluateVariable(analysis, binding.node) : undefined;
}

function evaluateVariable(
  analysis: Analysis,
  declaration: VariableDeclaration,
): Constant | undefined {
  const { resolving } = analysis;
  if (!isConst(declaration) || !declaration.initializer || resolving.has(declaration)) {
    return undefined;
  }
  resolving.add(declaration);
  const value = isIdentifier(declaration.name)
    ? evaluate(analysis, declaration.initializer)
    : undefined;
  resolving.delete(declaration);
  return value;
}

function evaluateMember(analysis: Analysis, owner: Ref, name: string): Constant | undefined {
  if (owner.kind === "global") {
    return owner.name === "Math" && name === "PI" ? Math.PI : undefined;
  }
  const value = owner.kind === "record" ? recordProperty(owner.node, name) : undefined;
  return value && evaluate(analysis, value);
}

function evaluateProperty(
  analysis: Analysis,
  { expression, name }: PropertyAccessExpression,
): Constant | undefined {
  const owner = resolveRef(analysis, expression);
  if (owner?.kind !== "array") {
    return owner && evaluateMember(analysis, owner, name.text);
  }
  return evaluateLength(analysis, owner.node, expression, name.text);
}

function isLength(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_ELEMENTS;
}

/** The number of elements that an array is created with, if it is valid. */
export function arrayLength(analysis: Analysis, node: ArrayNode): number | undefined {
  if (isArrayLiteralExpression(node)) {
    return node.elements.length;
  }
  const argument = filledArray(node)?.arguments?.[0];
  const length = argument && evaluate(analysis, argument);
  return typeof length === "number" && isLength(length) ? length : undefined;
}

/** An element of a table that nothing can change. */
function evaluateAccess(
  analysis: Analysis,
  { expression, argumentExpression }: ElementAccessExpression,
): Constant | undefined {
  const table = resolveRef(analysis, expression);
  const index = evaluate(analysis, argumentExpression);
  if (table?.kind !== "array" || typeof index !== "number") {
    return undefined;
  }
  const elements = arrayElements(table.node);
  const element = isArrayLiteralExpression(table.node) ? elements[index] : undefined;
  const isKnown = isImmutable(analysis, table.node) && !elements.some(isSpreadElement);
  return isKnown && element !== undefined ? evaluate(analysis, element) : undefined;
}

const EVALUATORS: NodeHandlers<Analysis, Constant | undefined> = {
  [SyntaxKind.NumericLiteral]: handle(isNumericLiteral, (_, { text }) =>
    Number(text.replaceAll("_", "")),
  ),
  [SyntaxKind.StringLiteral]: handle(isStringLiteral, (_, { text }) => text),
  [SyntaxKind.NoSubstitutionTemplateLiteral]: handle(
    isNoSubstitutionTemplateLiteral,
    (_, { text }) => text,
  ),
  [SyntaxKind.TrueKeyword]: () => true,
  [SyntaxKind.FalseKeyword]: () => false,
  [SyntaxKind.Identifier]: handle(isIdentifier, evaluateIdentifier),
  [SyntaxKind.PropertyAccessExpression]: handle(isPropertyAccessExpression, evaluateProperty),
  [SyntaxKind.PrefixUnaryExpression]: handle(isPrefixUnaryExpression, evaluatePrefix),
  [SyntaxKind.BinaryExpression]: handle(isBinaryExpression, evaluateBinary),
  [SyntaxKind.CallExpression]: handle(isCallExpression, evaluateCall),
  [SyntaxKind.ElementAccessExpression]: handle(isElementAccessExpression, evaluateAccess),
};

/** Whether a variable only names a compile-time value, so it needs no storage. */
export function isStaticVariable(analysis: Analysis, node: VariableDeclaration): boolean {
  const { name, initializer } = node;
  const isConstant =
    isConst(node) &&
    isIdentifier(name) &&
    initializer !== undefined &&
    evaluate(analysis, initializer) !== undefined;
  return isConstant || isAlias(analysis, node);
}

/** The compile-time value of an expression, or `undefined` when it needs the device. */
export function evaluate(analysis: Analysis, node: Node): Constant | undefined {
  const target = unwrap(node);
  return EVALUATORS[target.kind]?.(analysis, target);
}
