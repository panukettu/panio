import {
  type BinaryExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isIdentifier,
  isParameterDeclaration,
  isVariableDeclaration,
} from "tsrs/ast";

import {
  descendants,
  enclosingFunction,
  isComma,
  isValueAssignment,
  unwrap,
  writtenTarget,
} from "../ast.ts";
import { isIntName } from "../ctypes.ts";
import { resolveBinding, unalias } from "../scope.ts";
import type { Analysis } from "../types.ts";
import { evaluate } from "./constants.ts";
import { resolveRef } from "./refs.ts";
import { projectNodes } from "./resizes.ts";

export type ClockName = "now" | "nowUs";

/** What a clock gave, or a sum with that. */
interface ClockTime {
  readonly clock: ClockName;
  /** Whether something was added, so that it starts over at another moment than the clock. */
  readonly isDeadline: boolean;
}

/** A variable, a parameter, or the name of a state field. */
export type Place = Node | string;

interface Clocks {
  readonly analysis: Analysis;
  /** The variables and state fields that hold nothing but times of one clock. */
  readonly times: ReadonlyMap<Place, ClockTime>;
}

/** After how long the `u32` of a clock starts over. */
const PERIODS: Readonly<Record<ClockName, string>> = { now: "49.7 days", nowUs: "71.6 minutes" };

const ORDER_OPERATORS = new Set([
  SyntaxKind.LessThanToken,
  SyntaxKind.LessThanEqualsToken,
  SyntaxKind.GreaterThanToken,
  SyntaxKind.GreaterThanEqualsToken,
]);

const ADDITIONS = new Set([SyntaxKind.PlusToken, SyntaxKind.PlusEqualsToken]);

export function isOrderTest(node: Node): node is BinaryExpression {
  return isBinaryExpression(node) && ORDER_OPERATORS.has(node.operatorToken.kind);
}

export function placeAt(analysis: Analysis, node: Node): Place | undefined {
  const target = unwrap(node);
  const ref = resolveRef(analysis, target);
  if (ref?.kind === "stateField") {
    return ref.name;
  }
  const binding = isIdentifier(target) ? resolveBinding(analysis.project, target) : undefined;
  return binding?.kind === "declaration" ? binding.node : undefined;
}

/* ---- Times ---- */

/** The name of the library function that `node` calls. */
function builtinAt(analysis: Analysis, node: Node): string | undefined {
  const callee = isCallExpression(node) ? resolveRef(analysis, node.expression) : undefined;
  return callee?.kind === "builtin" ? callee.name : undefined;
}

export function clockAt(analysis: Analysis, node: Node): ClockName | undefined {
  const name = builtinAt(analysis, node);
  return name === "now" || name === "nowUs" ? name : undefined;
}

/** `now() + 500`, whatever is added, unless that is a time too. */
function sumAt(
  clocks: Clocks,
  { left, operatorToken, right }: BinaryExpression,
): ClockTime | undefined {
  const [first, second] = [timeAt(clocks, left), timeAt(clocks, right)];
  const time = first ?? second;
  const isSum = ADDITIONS.has(operatorToken.kind) && (first === undefined || second === undefined);
  return isSum && time ? { ...time, isDeadline: true } : undefined;
}

function numberArgument(analysis: Analysis, node: Node): Node | undefined {
  if (!isCallExpression(node) || node.arguments.length !== 1) {
    return undefined;
  }
  const callee = resolveRef(analysis, node.expression);
  return callee?.kind === "global" && callee.name === "Number" ? node.arguments[0] : undefined;
}

function binaryTime(clocks: Clocks, target: BinaryExpression): ClockTime | undefined {
  const isWrapped =
    target.operatorToken.kind === SyntaxKind.GreaterThanGreaterThanGreaterThanToken &&
    evaluate(clocks.analysis, target.right) === 0;
  return isWrapped ? timeAt(clocks, target.left) : sumAt(clocks, target);
}

function timeAt(clocks: Clocks, node: Node): ClockTime | undefined {
  const { analysis, times } = clocks;
  const target = unwrap(node);
  const inner = isComma(target) ? target.right : numberArgument(analysis, target);
  if (inner !== undefined) {
    return timeAt(clocks, inner);
  }
  const clock = clockAt(analysis, target);
  if (clock !== undefined) {
    return { clock, isDeadline: false };
  }
  if (isBinaryExpression(target)) {
    return binaryTime(clocks, target);
  }
  const place = placeAt(analysis, target);
  return place === undefined ? undefined : times.get(place);
}

/** A value that the program stores; for `+=` and the like, the whole assignment. */
interface Store {
  readonly place: Place;
  readonly value: Node;
}

function storesAt(analysis: Analysis, node: Node): readonly Store[] {
  if (isVariableDeclaration(node) || isBindingElement(node)) {
    return node.initializer ? [{ place: node, value: node.initializer }] : [];
  }
  const target = writtenTarget(node);
  const place = target && placeAt(analysis, target);
  const isPlain = isBinaryExpression(node) && isValueAssignment(node.operatorToken.kind);
  return place === undefined ? [] : [{ place, value: isPlain ? node.right : node }];
}

/** Whether a value is what the place holds plus something, as in `next += 500`. */
function movesOn(analysis: Analysis, { place, value }: Store): boolean {
  return (
    isBinaryExpression(value) &&
    ADDITIONS.has(value.operatorToken.kind) &&
    placeAt(analysis, value.left) === place
  );
}

/** What a place holds that only gets times, apart from a constant to start with. */
function commonTime(clocks: Clocks, stores: readonly Store[]): ClockTime | undefined {
  const { analysis } = clocks;
  const given = stores.filter(({ value }) => evaluate(analysis, value) === undefined);
  const sources = given.filter((store) => !movesOn(analysis, store));
  const times = sources.map(({ value }) => timeAt(clocks, value));
  const clock = times[0]?.clock;
  if (clock === undefined || times.some((time) => time?.clock !== clock)) {
    return undefined;
  }
  const isMoved = sources.length < given.length;
  return { clock, isDeadline: isMoved || times.some((time) => time?.isDeadline) };
}

function collectClocks(analysis: Analysis): Clocks {
  const nodes = projectNodes(analysis);
  const times = new Map<Place, ClockTime>();
  const isUsed = nodes.some((node) => clockAt(analysis, node) !== undefined);
  const stores = isUsed ? nodes.flatMap((node) => storesAt(analysis, node)) : [];
  const places = [...Map.groupBy(stores, ({ place }) => place)].filter(
    ([place]) => typeof place === "string" || !isParameterDeclaration(place),
  );
  // Variables come before their uses; the second round is for state that is read before its writes.
  for (const [place, values] of [...places, ...places]) {
    const time = commonTime({ analysis, times }, values);
    if (time !== undefined) {
      times.set(place, time);
    }
  }
  return { analysis, times };
}

/* ---- Comparisons ---- */

/** Whether the name of a difference is an integer, which starts over like the clock. */
function startsOver({ project }: Analysis, node: Node): boolean {
  const fact = project.facts.ofNode.get(unwrap(node));
  return fact?.kind === "scalar" && isIntName(fact.name);
}

function unwrappedDifference(analysis: Analysis, target: Node): Node | undefined {
  if (isComma(target)) {
    return target.right;
  }
  if (isCallExpression(target) && builtinAt(analysis, target) === "asU32") {
    return target.arguments[0];
  }
  return numberArgument(analysis, target);
}

/** `now() - since` without `>>> 0`, also behind the name of a `const`. */
function differenceAt(analysis: Analysis, node: Node): BinaryExpression | undefined {
  const target = unalias(analysis.project, node);
  const inner = unwrappedDifference(analysis, target);
  if (inner !== undefined) {
    return differenceAt(analysis, inner);
  }
  const isDifference =
    isBinaryExpression(target) && target.operatorToken.kind === SyntaxKind.MinusToken;
  return isDifference && !startsOver(analysis, node) ? target : undefined;
}

/** A comparison of two times of one clock, or of the difference between them. */
interface ClockTest {
  readonly node: BinaryExpression;
  readonly difference: BinaryExpression | undefined;
  readonly clock: ClockName;
  /** The time that something was added to. */
  readonly deadline: Node | undefined;
  /** The same for all tests of the same two times. */
  readonly key: string;
}

function clockTest(clocks: Clocks, node: BinaryExpression): readonly ClockTest[] {
  const { analysis } = clocks;
  const difference = differenceAt(analysis, node.left) ?? differenceAt(analysis, node.right);
  const { left, right } = difference ?? node;
  const [first, second] = [timeAt(clocks, left), timeAt(clocks, right)];
  if (first === undefined || first.clock !== second?.clock) {
    return [];
  }
  const later = second.isDeadline ? right : undefined;
  const deadline = first.isDeadline ? left : later;
  const key = [left.getText(), right.getText()].toSorted().join(" ");
  return [{ node, difference, clock: first.clock, deadline, key }];
}

/** Whether a deadline is compared with the time that it was calculated from. */
function comparesSource(analysis: Analysis, { node, deadline }: ClockTest): boolean {
  if (deadline === undefined) {
    return false;
  }
  const source = placeAt(analysis, deadline === node.left ? node.right : node.left);
  const parts = descendants(unalias(analysis.project, deadline));
  return source !== undefined && parts.some((part) => placeAt(analysis, part) === source);
}

/** Whether a test asks if a time has started over: `now() < since`, or `now() - since < 0`. */
function asksForWrap({ analysis }: Clocks, test: ClockTest): boolean {
  const { node, difference, deadline } = test;
  if (difference === undefined) {
    return deadline === undefined || comparesSource(analysis, test);
  }
  const limit = evaluate(analysis, node.left) ?? evaluate(analysis, node.right);
  return deadline === undefined && typeof limit === "number" && limit <= 0;
}

function warn({ analysis }: Clocks, { node, difference, deadline, clock }: ClockTest): void {
  if (deadline !== undefined) {
    const message = `\`${deadline.getText()}\` is calculated from \`${clock}()\`, which starts over every ${PERIODS[clock]}, and this comparison can be wrong if that happens in between; keep the start time and compare \`(${clock}() - since) >>> 0\` with the duration`;
    analysis.reporter.warn(node, "CLOCK_WRAP", message);
  } else if (difference !== undefined) {
    const text = difference.getText();
    const message = `\`${text}\` is negative if \`${clock}()\` starts over in between, as it does every ${PERIODS[clock]}, and comparing it can be wrong then; write \`(${text}) >>> 0\``;
    analysis.reporter.warn(difference, "CLOCK_WRAP", message);
  }
}

/** Reports comparisons of times that can go wrong when the clock starts over. */
export function checkClocks(analysis: Analysis): void {
  const clocks = collectClocks(analysis);
  if (clocks.times.size === 0) {
    return;
  }
  const tests = projectNodes(analysis)
    .filter(isOrderTest)
    .flatMap((node) => clockTest(clocks, node));
  const questions = Map.groupBy(
    tests.filter((test) => asksForWrap(clocks, test)),
    ({ node }) => enclosingFunction(node),
  );
  for (const test of tests) {
    const deadline = test.deadline?.getText();
    const isAsked = questions
      .get(enclosingFunction(test.node))
      ?.some(
        ({ key, deadline: known }) => key === test.key || (known && known.getText() === deadline),
      );
    if (isAsked !== true) {
      warn(clocks, test);
    }
  }
}
