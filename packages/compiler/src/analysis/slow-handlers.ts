import {
  type CallExpression,
  type ForStatement,
  type Node,
  type Statement,
  SyntaxKind,
  isAwaitExpression,
  isBinaryExpression,
  isBlock,
  isBreakStatement,
  isCallExpression,
  isConditionalExpression,
  isContinueStatement,
  isForStatement,
  isIfStatement,
  isLabeledStatement,
  isReturnStatement,
  isSwitchStatement,
} from "tsrs/ast";

import {
  type NodeHandlers,
  children,
  handle,
  isFunctionNode,
  isLogicalAssignment,
  ownDescendants,
  unwrap,
} from "../ast.ts";
import { constantRounds } from "../lower/counters.ts";
import type { Analysis, EveryRegistration, FunctionNode, ProgramModel } from "../types.ts";
import { evaluate } from "./constants.ts";
import { resolveRef } from "./refs.ts";

interface Walk {
  readonly analysis: Analysis;
  /** The functions around the current node, so that recursion ends. */
  readonly callers: readonly FunctionNode[];
  /** What is known already: helpers that call helpers twice would take exponential time. */
  readonly waits: Map<FunctionNode, number>;
}

const SHORT_CIRCUITS = new Set([
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
]);

/** Statements that can run their parts any number of times, or only some of them. */
const UNCERTAIN = new Set([
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.SwitchStatement,
]);

const LOOP_EXITS = new Set([
  SyntaxKind.ReturnStatement,
  SyntaxKind.BreakStatement,
  SyntaxKind.ContinueStatement,
]);

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** The parts of `node` that run whenever it does. */
function certainParts(node: Node): readonly Node[] {
  if (isFunctionNode(node) || UNCERTAIN.has(node.kind)) {
    return [];
  }
  const isPartial =
    isBinaryExpression(node) &&
    (SHORT_CIRCUITS.has(node.operatorToken.kind) || isLogicalAssignment(node.operatorToken.kind));
  return isPartial ? [node.left] : children(node);
}

const LOOP_KINDS = new Set([
  SyntaxKind.ForStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.ForOfStatement,
]);

function catchesJump(container: Node, jump: Node): boolean {
  const label = isBreakStatement(jump) || isContinueStatement(jump) ? jump.label?.text : undefined;
  if (label !== undefined) {
    return isLabeledStatement(container) && container.label.text === label;
  }
  return LOOP_KINDS.has(container.kind) || (isBreakStatement(jump) && isSwitchStatement(container));
}

function leavesStatement(statement: Statement, node: Node): boolean {
  if (isReturnStatement(node)) {
    return true;
  }
  if (!isBreakStatement(node) && !isContinueStatement(node)) {
    return false;
  }
  let current: Node = node.parent;
  while (current !== statement.parent) {
    if (catchesJump(current, node)) {
      return false;
    }
    current = current.parent;
  }
  return true;
}

function mayLeave(statement: Statement): boolean {
  return [statement, ...ownDescendants(statement)].some((node) => leavesStatement(statement, node));
}

/** Nothing counts behind a statement that can leave the block or function. */
function blockWait(walk: Walk, statements: readonly Statement[]): number {
  const end = statements.findIndex(mayLeave);
  const passed = end === -1 ? statements : statements.slice(0, end + 1);
  return sum(passed.map((statement) => leastWait(walk, statement)));
}

function loopWait(walk: Walk, loop: ForStatement): number {
  const rounds = constantRounds(walk.analysis, loop);
  const canLeave = ownDescendants(loop).some(({ kind }) => LOOP_EXITS.has(kind));
  const step = loop.incrementor ? leastWait(walk, loop.incrementor) : 0;
  return rounds === undefined || canLeave ? 0 : rounds * (leastWait(walk, loop.statement) + step);
}

/** Whatever the condition is, one of the branches runs. */
function choiceWait(walk: Walk, condition: Node, branches: readonly (Node | undefined)[]): number {
  const waits = branches.map((branch) => (branch === undefined ? 0 : leastWait(walk, branch)));
  return leastWait(walk, condition) + Math.min(...waits);
}

function sleepWait(analysis: Analysis, { arguments: [argument] }: CallExpression): number {
  const duration = argument && evaluate(analysis, argument);
  return typeof duration === "object" && duration.kind === "duration"
    ? Math.ceil(duration.us / 1000)
    : 0;
}

function callWait(walk: Walk, call: CallExpression): number {
  const callee = resolveRef(walk.analysis, call.expression);
  if (callee?.kind === "function") {
    return functionWait(walk, callee.node);
  }
  const isSleep = callee?.kind === "builtin" && callee.name === "sleep";
  return isSleep ? sleepWait(walk.analysis, call) : 0;
}

/** Only a call that is awaited or returned holds up the function around it. */
function awaitedWait(walk: Walk, node: Node): number {
  const target = unwrap(node);
  const before = leastWait(walk, target);
  return isCallExpression(target) ? before + callWait(walk, target) : before;
}

function functionWait(walk: Walk, node: FunctionNode): number {
  const { body } = node;
  const { callers, waits } = walk;
  if (body === undefined || callers.includes(node)) {
    return 0;
  }
  const inner = { ...walk, callers: [...callers, node] };
  const wait =
    waits.get(node) ?? (isBlock(body) ? leastWait(inner, body) : awaitedWait(inner, body));
  waits.set(node, wait);
  return wait;
}

const WAITS: NodeHandlers<Walk, number> = {
  [SyntaxKind.Block]: handle(isBlock, (walk, { statements }) => blockWait(walk, statements)),
  [SyntaxKind.ForStatement]: handle(isForStatement, loopWait),
  [SyntaxKind.IfStatement]: handle(isIfStatement, (walk, node) =>
    choiceWait(walk, node.expression, [node.thenStatement, node.elseStatement]),
  ),
  [SyntaxKind.ConditionalExpression]: handle(isConditionalExpression, (walk, node) =>
    choiceWait(walk, node.condition, [node.whenTrue, node.whenFalse]),
  ),
  [SyntaxKind.AwaitExpression]: handle(isAwaitExpression, (walk, { expression }) =>
    awaitedWait(walk, expression),
  ),
  [SyntaxKind.ReturnStatement]: handle(isReturnStatement, (walk, { expression }) =>
    expression === undefined ? 0 : awaitedWait(walk, expression),
  ),
};

/** The milliseconds that `node` sleeps every time it runs, on the shortest way through it. */
function leastWait(walk: Walk, node: Node): number {
  return (
    WAITS[node.kind]?.(walk, node) ?? sum(certainParts(node).map((part) => leastWait(walk, part)))
  );
}

/**
 * Runs of a handler never overlap, and only one can wait for its turn. Sleeps as long as the interval
 * leave no time for anything else, so each run starts later than the one before until ticks are lost.
 */
function checkPeriod(walk: Walk, { periodMs, handler, node }: EveryRegistration): void {
  const wait = functionWait(walk, handler);
  if (wait >= periodMs) {
    const message = `each run of this handler sleeps for at least ${wait} ms, but the interval is ${periodMs} ms; only one more run can wait, so ticks can be dropped`;
    walk.analysis.reporter.warn(node, "SLOW_HANDLER", message);
  }
}

export function checkSlowHandlers(analysis: Analysis, { registrations }: ProgramModel): void {
  const walk = { analysis, callers: [], waits: new Map<FunctionNode, number>() };
  for (const registration of registrations) {
    if (registration.kind === "every") {
      checkPeriod(walk, registration);
    }
  }
}
