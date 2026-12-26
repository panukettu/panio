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
import { descendants, unwrap, writtenTarget } from "../ast.ts";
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

/** The constant that a counter starts with in the header of its loop. */
function startValue(
  analysis: Analysis,
  { initializer }: ForStatement,
  counter: VariableDeclaration,
): number | undefined {
  return counter.parent === initializer ? integerAt(analysis, counter.initializer) : undefined;
}

/** How a loop ends whose limit and step are constant. */
interface Count {
  /** Rounds that it takes; 0 if nobody knows where the counter starts. */
  readonly rounds: number;
  /** The first value of the counter that ends the loop. */
  readonly exit: number;
}

function countOf(
  analysis: Analysis,
  loop: ForStatement,
  { counter, operator, limit }: Comparison,
): Count | undefined {
  const step = loop.incrementor ? stepOf(analysis, loop.incrementor, counter) : 0;
  const exit = EXITS[operator];
  if (exit?.direction !== Math.sign(step)) {
    return undefined;
  }
  const edge = limit + exit.overshoot;
  const start = startValue(analysis, loop, counter) ?? edge;
  const rounds = Math.max(0, Math.ceil((edge - start) / step));
  return { rounds, exit: start + rounds * step };
}

function counterType({ locals }: FunctionScope, counter: Node): IntName | undefined {
  const local = locals.get(counter);
  return local && intOf(local.type);
}

function checkExit(scope: FunctionScope, loop: ForStatement, comparison: Comparison): void {
  const { analysis } = scope.codegen;
  const intName = counterType(scope, comparison.counter);
  const exit = countOf(analysis, loop, comparison)?.exit;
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

function comparisonOf(
  analysis: Analysis,
  { condition: node }: ForStatement,
): Comparison | undefined {
  const condition = node && unwrap(node);
  return condition && isBinaryExpression(condition) ? comparisonIn(analysis, condition) : undefined;
}

function isWrittenIn(analysis: Analysis, body: Node, counter: VariableDeclaration): boolean {
  return [body, ...descendants(body)].some((node) => {
    const target = writtenTarget(node);
    return target !== undefined && variableAt(analysis, target) === counter;
  });
}

/** The size of a counter as its type gives it; plain numbers have at least 32 bits. */
function declaredRange({ project }: Analysis, { name }: VariableDeclaration) {
  const fact = project.facts.ofNode.get(name);
  return intRange(fact?.kind === "scalar" ? (intOf(fact) ?? "i32") : "i32");
}

/** How often a loop runs that only counts from one constant to another. */
export function constantRounds(analysis: Analysis, loop: ForStatement): number | undefined {
  const comparison = comparisonOf(analysis, loop);
  if (
    comparison === undefined ||
    startValue(analysis, loop, comparison.counter) === undefined ||
    isWrittenIn(analysis, loop.statement, comparison.counter)
  ) {
    return undefined;
  }
  const [min, max] = declaredRange(analysis, comparison.counter);
  const { rounds, exit = Infinity } = countOf(analysis, loop, comparison) ?? {};
  return exit >= min && exit <= max ? rounds : undefined;
}

/** C counters wrap where JavaScript numbers go on, so a limit out of range never ends a loop. */
export function checkCounter(scope: FunctionScope, loop: ForStatement): void {
  const comparison = comparisonOf(scope.codegen.analysis, loop);
  if (comparison !== undefined) {
    checkExit(scope, loop, comparison);
  }
}
