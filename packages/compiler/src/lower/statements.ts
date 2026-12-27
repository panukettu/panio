import {
  type Block,
  type BreakStatement,
  type DoStatement,
  type Expression,
  type ExpressionStatement,
  type ForStatement,
  type IfStatement,
  type Node,
  type ReturnStatement,
  type Statement,
  SyntaxKind,
  type VariableStatement,
  type WhileStatement,
  isAwaitExpression,
  isBlock,
  isBreakStatement,
  isDoStatement,
  isExpressionStatement,
  isForOfStatement,
  isForStatement,
  isIfStatement,
  isReturnStatement,
  isSwitchStatement,
  isVariableDeclarationList,
  isVariableStatement,
  isWhileStatement,
} from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { returnsResponse } from "../analysis/streams.ts";
import { type NodeHandlers, handle, ownDescendants, unwrap } from "../ast.ts";
import { VOID, countsUsers, valueType } from "../ctypes.ts";
import type { Captured, FunctionScope } from "../types.ts";
import { lowerEffect } from "./assignments.ts";
import { awaitCall } from "./await.ts";
import { returnFromCallback } from "./callbacks.ts";
import { checkCounter } from "./counters.ts";
import { lowerAs, lowerCondition } from "./expressions.ts";
import { lowerForOf } from "./for-of.ts";
import { lowerResponse } from "./http.ts";
import { sharedValue } from "./managed.ts";
import { isPromiseCall } from "./promises.ts";
import { dropsFrom, inRegion, testInRegion } from "./regions.ts";
import { resultOf, returnArray, returnsArray } from "./results.ts";
import { lowerSwitch } from "./switch.ts";
import { capture, coerce, fail, group, localName, temporary, ungroup, zeroOf } from "./values.ts";
import { lowerVariable } from "./variables.ts";

/* ---- Return ---- */

/** The value of a `return`, unless that is an array. */
function returnedValue(scope: FunctionScope, node: Node): string {
  const target = unwrap(node);
  const { returns = VOID } = scope.unit ?? {};
  if (isPromiseCall(scope.codegen.analysis, target)) {
    const value = awaitCall(scope, target);
    if (returns.kind === "void" && value.type.kind === "pointer") {
      resultOf(scope, target, value);
    }
    return returns.kind === "void" ? "" : coerce(scope, node, value, returns);
  }
  if (returns.kind === "void") {
    lowerEffect(scope, target);
    return "";
  }
  return lowerAs(scope, target, returns);
}

/** A `return` without a value stands for `return undefined`. */
function emptyReturn({ codegen, unit }: FunctionScope): string {
  const { returns = VOID } = unit ?? {};
  return returns.kind === "void" ? "" : zeroOf(codegen, returns);
}

/** Code whose value stays the same when the arrays of the function go away. */
const KEPT_VALUE = /^[\w.]*$/u;

/** The value for a caller, which then has to give back what it holds. */
function givenValue({ codegen, unit }: FunctionScope, node: Node, value: string): string {
  const { returns: type = VOID } = unit ?? {};
  return type.kind === "pointer" ? value : sharedValue(codegen, { node, type, value });
}

/** Computes a value that can depend on arrays before those go away. */
function keptValue(scope: FunctionScope, value: string): string {
  const { returns = VOID } = scope.unit ?? {};
  const drops = dropsFrom(scope);
  if (
    drops.length === 0 ||
    (KEPT_VALUE.test(value) && !countsUsers(scope.codegen.analysis, returns))
  ) {
    scope.lines.push(...drops);
    return value;
  }
  const kept = temporary(scope, "result", valueType(returns));
  scope.lines.push(`${kept} = ${ungroup(value)};`, ...drops);
  return kept;
}

function lowerResult(scope: FunctionScope, node: Node | undefined): string {
  if (node === undefined) {
    return emptyReturn(scope);
  }
  return returnsArray(scope)
    ? returnArray(scope, node)
    : givenValue(scope, node, returnedValue(scope, node));
}

/** The response is in the connection, so the function only ends. */
function returnResponse(scope: FunctionScope, node: Node): void {
  lowerResponse(scope, node);
  const end = scope.unit?.suspends === true ? "return PANIO_POLL_READY;" : "return;";
  scope.lines.push(...dropsFrom(scope), end);
}

export function lowerReturnValue(scope: FunctionScope, node: Node | undefined): void {
  const { codegen, unit } = scope;
  if (
    node !== undefined &&
    unit !== undefined &&
    returnsResponse(codegen.analysis.project, unit.node)
  ) {
    returnResponse(scope, node);
    return;
  }
  const value = lowerResult(scope, node);
  if (scope.unit?.suspends === true) {
    scope.lines.push(
      ...(value === "" ? [] : [`f->ret = ${value};`]),
      ...dropsFrom(scope),
      "return PANIO_POLL_READY;",
    );
    return;
  }
  const kept = keptValue(scope, value);
  scope.lines.push(kept === "" ? "return;" : `return ${ungroup(kept)};`);
}

function lowerReturn(scope: FunctionScope, { expression }: ReturnStatement): void {
  const callback = scope.callbacks.at(-1);
  if (callback === undefined) {
    lowerReturnValue(scope, expression);
  } else {
    returnFromCallback(scope, callback, expression);
  }
}

/* ---- Branches ---- */

/** The statements of a block without braces of its own. */
export function lowerBody(scope: FunctionScope, node: Block | Statement): void {
  inRegion(scope, "block", node, () => {
    for (const statement of isBlock(node) ? node.statements : [node]) {
      lowerStatement(scope, statement);
    }
  });
}

function lowerTest(scope: FunctionScope, node: Expression): string {
  return testInRegion(scope, node, () => lowerCondition(scope, node));
}

function lowerIf(scope: FunctionScope, node: IfStatement): void {
  scope.lines.push(`if (${ungroup(lowerTest(scope, node.expression))}) {`);
  lowerBody(scope, node.thenStatement);
  if (node.elseStatement !== undefined) {
    scope.lines.push("} else {");
    lowerBody(scope, node.elseStatement);
  }
  scope.lines.push("}");
}

function lowerBreak(scope: FunctionScope, node: BreakStatement): void {
  const target = scope.breakTargets.at(-1);
  if (target?.kind === "switch") {
    fail(scope, node, "`break` must be the last statement of a `case`");
  }
  const depth = target?.kind === "loop" ? target.depth : 0;
  scope.lines.push(...dropsFrom(scope, depth), "break;");
}

function lowerContinue(scope: FunctionScope): void {
  const loop = scope.breakTargets.findLast((target) => target.kind === "loop");
  const leave = loop?.next === undefined ? "continue;" : `goto ${loop.next};`;
  scope.lines.push(...dropsFrom(scope, loop?.depth), leave);
}

/* ---- Loops ---- */

const LOOP_EXITS = new Set([SyntaxKind.BreakStatement, SyntaxKind.ReturnStatement]);

/** Tasks share one thread, so an endless loop has to pause somewhere. */
function checkBlocking(scope: FunctionScope, loop: Node, condition: Expression | undefined): void {
  const { analysis } = scope.codegen;
  const isEndless = condition === undefined || evaluate(analysis, condition) === true;
  const canLeave = ownDescendants(loop).some(
    (node) => isAwaitExpression(node) || LOOP_EXITS.has(node.kind),
  );
  if (isEndless && !canLeave) {
    const message =
      "this loop never pauses, so no other task or handler can run; `await` inside it";
    analysis.reporter.warn(loop, "BLOCKING_LOOP", message);
  }
}

export function lowerLoopBody(scope: FunctionScope, body: Statement): void {
  scope.breakTargets.push({ kind: "loop", depth: scope.regions.length });
  lowerBody(scope, body);
  scope.breakTargets.pop();
}

/** Runs `end` after every round, also after a `continue`. */
function lowerRound(scope: FunctionScope, body: Statement, end: readonly string[]): void {
  const next = localName(scope, "next");
  scope.breakTargets.push({ kind: "loop", depth: scope.regions.length, next });
  const { setup } = capture(scope, () => lowerBody(scope, body));
  scope.breakTargets.pop();
  const label = setup.includes(`goto ${next};`) ? [`${next}:;`] : [];
  scope.lines.push(...setup, ...label, ...end);
}

/** The code before the body that leaves the loop once the condition is false. */
function loopTest(scope: FunctionScope, condition: Expression | undefined): Captured<string> {
  const { setup, value } = capture(scope, () => (condition ? lowerTest(scope, condition) : ""));
  return setup.length === 0
    ? { setup, value: ungroup(value) }
    : { setup: [...setup, `if (!${group(value)}) break;`], value: "" };
}

function lowerWhile(scope: FunctionScope, node: WhileStatement): void {
  checkBlocking(scope, node, node.expression);
  const { setup, value } = loopTest(scope, node.expression);
  scope.lines.push(setup.length === 0 ? `while (${value}) {` : "for (;;) {", ...setup);
  lowerLoopBody(scope, node.statement);
  scope.lines.push("}");
}

function lowerDo(scope: FunctionScope, node: DoStatement): void {
  checkBlocking(scope, node, node.expression);
  const { setup, value } = loopTest(scope, node.expression);
  scope.lines.push(setup.length === 0 ? "do {" : "for (;;) {");
  lowerRound(scope, node.statement, setup);
  scope.lines.push(setup.length === 0 ? `} while (${value});` : "}");
}

function lowerForInitializer(scope: FunctionScope, node: Node): void {
  if (!isVariableDeclarationList(node)) {
    lowerEffect(scope, node);
    return;
  }
  for (const declaration of node.declarations) {
    lowerVariable(scope, declaration);
  }
}

/** An assignment or a call that fits the head of a C loop. */
const SINGLE_STEP = /^(?!if |\{)[^;]*;$/u;

function lowerRounds(scope: FunctionScope, node: ForStatement): void {
  const { condition, incrementor, statement } = node;
  const { setup, value } = loopTest(scope, condition);
  const { setup: steps } = capture(scope, () => {
    if (incrementor !== undefined) {
      inRegion(scope, "statement", incrementor, () => lowerEffect(scope, incrementor));
    }
  });
  const [step = ";"] = steps;
  const isSingle = steps.length <= 1 && SINGLE_STEP.test(step);
  scope.lines.push(`for (; ${value}; ${isSingle ? step.slice(0, -1) : ""}) {`, ...setup);
  if (isSingle) {
    lowerLoopBody(scope, statement);
  } else {
    lowerRound(scope, statement, steps);
  }
  scope.lines.push("}");
}

function lowerFor(scope: FunctionScope, node: ForStatement): void {
  const { initializer } = node;
  checkBlocking(scope, node, node.condition);
  scope.lines.push("{");
  inRegion(scope, "block", node, () => {
    if (initializer !== undefined) {
      inRegion(scope, "statement", initializer, () => lowerForInitializer(scope, initializer));
    }
    checkCounter(scope, node);
    lowerRounds(scope, node);
  });
  scope.lines.push("}");
}

/* ---- Statements ---- */

function lowerDeclarations(scope: FunctionScope, node: VariableStatement): void {
  for (const declaration of node.declarationList.declarations) {
    lowerVariable(scope, declaration);
  }
}

function lowerBlock(scope: FunctionScope, node: Block): void {
  scope.lines.push("{");
  lowerBody(scope, node);
  scope.lines.push("}");
}

function skip(): void {
  // Types and nested functions emit no code where they are declared.
}

const STATEMENTS: NodeHandlers<FunctionScope, void> = {
  [SyntaxKind.VariableStatement]: handle(isVariableStatement, lowerDeclarations),
  [SyntaxKind.ExpressionStatement]: handle(
    isExpressionStatement,
    (scope, { expression }: ExpressionStatement) => lowerEffect(scope, expression),
  ),
  [SyntaxKind.IfStatement]: handle(isIfStatement, lowerIf),
  [SyntaxKind.WhileStatement]: handle(isWhileStatement, lowerWhile),
  [SyntaxKind.DoStatement]: handle(isDoStatement, lowerDo),
  [SyntaxKind.ForStatement]: handle(isForStatement, lowerFor),
  [SyntaxKind.ForOfStatement]: handle(isForOfStatement, lowerForOf),
  [SyntaxKind.SwitchStatement]: handle(isSwitchStatement, lowerSwitch),
  [SyntaxKind.ReturnStatement]: handle(isReturnStatement, lowerReturn),
  [SyntaxKind.BreakStatement]: handle(isBreakStatement, lowerBreak),
  [SyntaxKind.ContinueStatement]: lowerContinue,
  [SyntaxKind.Block]: handle(isBlock, lowerBlock),
  [SyntaxKind.EmptyStatement]: skip,
  [SyntaxKind.FunctionDeclaration]: skip,
  [SyntaxKind.InterfaceDeclaration]: skip,
  [SyntaxKind.TypeAliasDeclaration]: skip,
};

export function lowerStatement(scope: FunctionScope, node: Node): void {
  const lower = STATEMENTS[node.kind];
  if (lower === undefined) {
    fail(scope, node, "this statement cannot be compiled for a microcontroller");
  }
  inRegion(scope, "statement", node, () => lower?.(scope, node));
}
