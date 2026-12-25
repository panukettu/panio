import {
  type BinaryExpression,
  type BindingElement,
  type CallExpression,
  type Identifier,
  type Node,
  type PrefixUnaryExpression,
  type PropertyAccessExpression,
  SyntaxKind,
  type VariableDeclaration,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isStringLiteral,
  isVariableDeclaration,
} from "typescript/ast";

import { type NodeHandlers, handle, isConst, unwrap } from "../ast.ts";
import { intRange, isIntName } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, Constant } from "../types.ts";
import { declarationRef, isAlias, propertyKey, recordProperty, resolveRef } from "./refs.ts";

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
  return Math.trunc(Math.min(max, Math.max(min, value)));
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

/** A field destructured from a constant record. */
function evaluateElement(analysis: Analysis, node: BindingElement): Constant | undefined {
  const owner = declarationRef(analysis, node.parent.parent);
  const name = node.propertyName ?? node.name;
  const key = name && propertyKey(name);
  const value =
    owner?.kind === "record" && key !== undefined ? recordProperty(owner.node, key) : undefined;
  return value && evaluate(analysis, value);
}

function evaluateIdentifier(analysis: Analysis, node: Identifier): Constant | undefined {
  const binding = resolveBinding(analysis.project, node);
  if (binding?.kind !== "declaration") {
    return undefined;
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

function evaluateProperty(
  analysis: Analysis,
  node: PropertyAccessExpression,
): Constant | undefined {
  const owner = resolveRef(analysis, node.expression);
  if (owner?.kind === "global") {
    return owner.name === "Math" && node.name.text === "PI" ? Math.PI : undefined;
  }
  const value = owner?.kind === "record" ? recordProperty(owner.node, node.name.text) : undefined;
  return value && evaluate(analysis, value);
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
