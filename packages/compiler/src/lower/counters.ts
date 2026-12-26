import {
  type BinaryExpression,
  type Expression,
  type ForStatement,
  type Node,
  SyntaxKind,
  type VariableDeclaration,
  isBinaryExpression,
  isIdentifier,
  isPostfixUnaryExpression,
  isPrefixUnaryExpression,
  isVariableDeclaration,
} from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { unwrap } from "../ast.ts";
import { intOf, intRange } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, FunctionScope, IntName } from "../types.ts";

/** `counter < limit`, with the counter on the left. */
interface Comparison {
  readonly counter: VariableDeclaration;
  readonly operator: SyntaxKind;
  readonly limit: number;
}

/** An assignment of the form `variable = variable <operator> amount`; without an amount, by one. */
interface Update {
  readonly variables: readonly Node[];
  readonly operator: SyntaxKind;
  readonly amount?: Node;
}

/** Which way a counter has to go for the comparison to fail, and how far past the limit. */
interface Exit {
  readonly direction: 1 | -1;
  readonly overshoot: number;
}

const EXITS: Partial<Record<SyntaxKind, Exit>> = {
  [SyntaxKind.LessThanToken]: { direction: 1, overshoot: 0 },
  [SyntaxKind.LessThanEqualsToken]: { direction: 1, overshoot: 1 },
  [SyntaxKind.GreaterThanToken]: { direction: -1, overshoot: 0 },
  [SyntaxKind.GreaterThanEqualsToken]: { direction: -1, overshoot: -1 },
};

const MIRRORED: Partial<Record<SyntaxKind, SyntaxKind>> = {
  [SyntaxKind.LessThanToken]: SyntaxKind.GreaterThanToken,
  [SyntaxKind.LessThanEqualsToken]: SyntaxKind.GreaterThanEqualsToken,
  [SyntaxKind.GreaterThanToken]: SyntaxKind.LessThanToken,
  [SyntaxKind.GreaterThanEqualsToken]: SyntaxKind.LessThanEqualsToken,
};

const SIGNS: Partial<Record<SyntaxKind, number>> = {
  [SyntaxKind.PlusPlusToken]: 1,
  [SyntaxKind.PlusEqualsToken]: 1,
  [SyntaxKind.PlusToken]: 1,
  [SyntaxKind.MinusMinusToken]: -1,
  [SyntaxKind.MinusEqualsToken]: -1,
  [SyntaxKind.MinusToken]: -1,
};

function integerAt(analysis: Analysis, node: Node | undefined): number | undefined {
  const value = node && evaluate(analysis, node);
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function variableAt({ project }: Analysis, node: Node): VariableDeclaration | undefined {
  const target = unwrap(node);
  const binding = isIdentifier(target) ? resolveBinding(project, target) : undefined;
  return binding?.kind === "declaration" && isVariableDeclaration(binding.node)
    ? binding.node
    : undefined;
}

function comparisonIn(
  analysis: Analysis,
  { left, operatorToken: { kind }, right }: BinaryExpression,
): Comparison | undefined {
  const isMirrored = integerAt(analysis, left) !== undefined;
  const counter = variableAt(analysis, isMirrored ? right : left);
  const limit = integerAt(analysis, isMirrored ? left : right);
  const operator = isMirrored ? MIRRORED[kind] : kind;
  return counter === undefined || limit === undefined || operator === undefined
    ? undefined
    : { counter, operator, limit };
}

/** Splits `i++`, `i -= 2` and `i = i + 1`. */
function updateIn(node: Expression): Update | undefined {
  if (isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node)) {
    return { variables: [node.operand], operator: node.operator };
  }
  if (!isBinaryExpression(node)) {
    return undefined;
  }
  const { left, operatorToken, right } = node;
  const sum = unwrap(right);
  if (operatorToken.kind !== SyntaxKind.EqualsToken) {
    return { variables: [left], operator: operatorToken.kind, amount: sum };
  }
  return isBinaryExpression(sum)
    ? { variables: [left, sum.left], operator: sum.operatorToken.kind, amount: sum.right }
    : undefined;
}

/** The constant that `node` adds to the counter, or 0. */
function stepOf(analysis: Analysis, node: Expression, counter: VariableDeclaration): number {
  const update = updateIn(node);
  if (update?.variables.every((target) => variableAt(analysis, target) === counter) !== true) {
    return 0;
  }
  const { operator, amount } = update;
  const size = amount === undefined ? 1 : (integerAt(analysis, amount) ?? 0);
  return (SIGNS[operator] ?? 0) * size;
}

/** The first value of the counter that ends the loop; `undefined` unless it is constant. */
function exitValue(
  analysis: Analysis,
  { initializer, incrementor }: ForStatement,
  { counter, operator, limit }: Comparison,
): number | undefined {
  const step = incrementor ? stepOf(analysis, incrementor, counter) : 0;
  const exit = EXITS[operator];
  if (exit?.direction !== Math.sign(step)) {
    return undefined;
  }
  const edge = limit + exit.overshoot;
  const isDeclaredHere = counter.parent === initializer;
  const start = (isDeclaredHere ? integerAt(analysis, counter.initializer) : undefined) ?? edge;
  return start + Math.max(0, Math.ceil((edge - start) / step)) * step;
}

function counterType({ locals }: FunctionScope, counter: Node): IntName | undefined {
  const local = locals.get(counter);
  return local && intOf(local.type);
}

function checkExit(scope: FunctionScope, loop: ForStatement, comparison: Comparison): void {
  const { analysis } = scope.codegen;
  const intName = counterType(scope, comparison.counter);
  const exit = exitValue(analysis, loop, comparison);
  if (intName === undefined || exit === undefined) {
    return;
  }
  const [min, max] = intRange(intName);
  if (exit < min || exit > max) {
    const name = comparison.counter.name.getText();
    const message = `\`${name}\` has to reach ${exit} to end this loop, but \`${intName}\` (${min}..${max}) wraps before; use a larger type`;
    analysis.reporter.error(loop.condition ?? loop, "NUMBER_RANGE", message);
  }
}

/** C counters wrap where JavaScript numbers go on, so a limit out of range never ends a loop. */
export function checkCounter(scope: FunctionScope, loop: ForStatement): void {
  const condition = loop.condition && unwrap(loop.condition);
  const comparison =
    condition && isBinaryExpression(condition)
      ? comparisonIn(scope.codegen.analysis, condition)
      : undefined;
  if (comparison !== undefined) {
    checkExit(scope, loop, comparison);
  }
}
