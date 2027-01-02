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
} from "tsrs/ast";

import { evaluate } from "../analysis/constants.ts";
import { descendants, isComma, unwrap, writtenTarget } from "../ast.ts";
import { intOf, intRange, isOptional, optionalPlace } from "../ctypes.ts";
import { resolveBinding } from "../scope.ts";
import type { Analysis, FunctionScope, IntName } from "../types.ts";

/** `counter < limit`, with the counter on the left. */
interface Comparison {
  readonly counter: VariableDeclaration;
  readonly operator: SyntaxKind;
  readonly limit: number;
}

/** An assignment that adds `amount` to the variable, or takes it away; without an amount, by one. */
interface Update {
  readonly variables: readonly Node[];
  /** Absent for anything else that is assigned. */
  readonly sign: number | undefined;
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

/** Operators that assign what they compute. */
const STEPS: Partial<Record<SyntaxKind, number>> = {
  [SyntaxKind.PlusPlusToken]: 1,
  [SyntaxKind.PlusEqualsToken]: 1,
  [SyntaxKind.MinusMinusToken]: -1,
  [SyntaxKind.MinusEqualsToken]: -1,
};

/** Operators whose result still has to be assigned. */
const SIGNS: Partial<Record<SyntaxKind, number>> = {
  [SyntaxKind.PlusToken]: 1,
  [SyntaxKind.MinusToken]: -1,
};

export function integerAt(analysis: Analysis, node: Node | undefined): number | undefined {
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
export function updateIn(node: Node): Update | undefined {
  if (isPrefixUnaryExpression(node) || isPostfixUnaryExpression(node)) {
    return { variables: [node.operand], sign: STEPS[node.operator] };
  }
  if (!isBinaryExpression(node)) {
    return undefined;
  }
  const { left, operatorToken, right } = node;
  const sum = unwrap(right);
  if (operatorToken.kind !== SyntaxKind.EqualsToken) {
    return { variables: [left], sign: STEPS[operatorToken.kind], amount: sum };
  }
  return isBinaryExpression(sum)
    ? {
        variables: [left, sum.left],
        sign: SIGNS[sum.operatorToken.kind],
        amount: sum.right,
      }
    : undefined;
}

function commaParts(node: Node): readonly Node[] {
  const target = unwrap(node);
  return isComma(target) ? [...commaParts(target.left), ...commaParts(target.right)] : [target];
}

function writesCounter(analysis: Analysis, node: Node, counter: VariableDeclaration): boolean {
  return [node, ...descendants(node)].some((child) => {
    const target = writtenTarget(child);
    return target !== undefined && variableAt(analysis, target) === counter;
  });
}

function partStep(
  analysis: Analysis,
  node: Node,
  counter: VariableDeclaration,
): number | undefined {
  const update = updateIn(node);
  if (update?.variables.every((target) => variableAt(analysis, target) === counter) === true) {
    const { sign, amount } = update;
    const delta = amount === undefined ? 1 : integerAt(analysis, amount);
    return sign === undefined || delta === undefined ? undefined : sign * delta;
  }
  return writesCounter(analysis, node, counter) ? undefined : 0;
}

/** The constant that `node` adds to the counter, or 0. */
function stepOf(analysis: Analysis, node: Expression, counter: VariableDeclaration): number {
  let total = 0;
  for (const part of commaParts(node)) {
    const delta = partStep(analysis, part, counter);
    if (delta === undefined) {
      return 0;
    }
    total += delta;
  }
  return total;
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
  const type = locals.get(counter)?.type;
  return type && intOf(isOptional(type) ? optionalPlace(type) : type);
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

function finalCondition(node: Node | undefined): Node | undefined {
  let current = node && unwrap(node);
  while (current !== undefined && isComma(current)) {
    current = unwrap(current.right);
  }
  return current;
}

function comparisonOf(
  analysis: Analysis,
  { condition: node }: ForStatement,
): Comparison | undefined {
  const condition = finalCondition(node);
  return condition && isBinaryExpression(condition) ? comparisonIn(analysis, condition) : undefined;
}

/** Whether the body of a loop changes its counter, or another variable of the header does. */
function isWrittenBy(
  analysis: Analysis,
  { initializer, condition, statement }: ForStatement,
  counter: VariableDeclaration,
): boolean {
  const parts = [initializer, condition, statement].filter((part) => part !== undefined);
  return parts
    .flatMap((part) => [part, ...descendants(part)])
    .some((node) => {
      const target = writtenTarget(node);
      return target !== undefined && variableAt(analysis, target) === counter;
    });
}

/**
 * What a counter holds exactly, as its type gives it; plain numbers have at least 32 bits. An `f32`
 * stops counting where it rounds.
 */
function declaredRange({ project }: Analysis, { name }: VariableDeclaration) {
  const fact = project.facts.ofNode.get(name);
  const intName = fact?.kind === "scalar" ? intOf(fact) : undefined;
  return fact?.kind === "number" ? intRange("i32") : intName && intRange(intName);
}

/** How often a loop runs that only counts from one constant to another. */
export function constantRounds(analysis: Analysis, loop: ForStatement): number | undefined {
  const comparison = comparisonOf(analysis, loop);
  if (comparison === undefined) {
    return undefined;
  }
  const { counter } = comparison;
  const start = startValue(analysis, loop, counter);
  const range = declaredRange(analysis, counter);
  const count = countOf(analysis, loop, comparison);
  if (
    start === undefined ||
    range === undefined ||
    count === undefined ||
    isWrittenBy(analysis, loop, counter)
  ) {
    return undefined;
  }
  const [min, max] = range;
  return [start, count.exit].every((value) => value >= min && value <= max)
    ? count.rounds
    : undefined;
}

/** C counters wrap where JavaScript numbers go on, so a limit out of range never ends a loop. */
export function checkCounter(scope: FunctionScope, loop: ForStatement): void {
  const comparison = comparisonOf(scope.codegen.analysis, loop);
  if (comparison !== undefined) {
    checkExit(scope, loop, comparison);
  }
}
