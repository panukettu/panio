import {
  type Block,
  type BreakStatement,
  type ContinueStatement,
  type DoStatement,
  type Expression,
  type ExpressionStatement,
  type ForStatement,
  type IfStatement,
  type LabeledStatement,
  type Node,
  type ReturnStatement,
  type Statement,
  SyntaxKind,
  type VariableStatement,
  type WhileStatement,
  isBlock,
  isBreakStatement,
  isContinueStatement,
  isDoStatement,
  isExpressionStatement,
  isForOfStatement,
  isForStatement,
  isIfStatement,
  isLabeledStatement,
  isReturnStatement,
  isSwitchStatement,
  isVariableDeclarationList,
  isVariableStatement,
  isWhileStatement,
} from "tsrs/ast";

import { returnsResponse } from "../analysis/streams.ts";
import { type NodeHandlers, handle, peelLabels, unwrap } from "../ast.ts";
import { VOID, countsUsers, valueType } from "../ctypes.ts";
import type { BreakTarget, Captured, FunctionScope } from "../types.ts";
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

export function emitEnd(scope: FunctionScope, target: BreakTarget): void {
  if (target.usedEnd === true && target.end !== undefined) {
    scope.lines.push(`${target.end}:;`);
  }
}

function emitNext(scope: FunctionScope, target: BreakTarget): void {
  if (target.usedNext === true && target.next !== undefined) {
    scope.lines.push(`${target.next}:;`);
  }
}

function breakTarget(scope: FunctionScope, label: string | undefined): BreakTarget | undefined {
  return label === undefined
    ? scope.breakTargets.findLast(({ kind }) => kind !== "block")
    : scope.breakTargets.findLast(({ labels }) => labels.includes(label));
}

function lowerBreak(scope: FunctionScope, { label }: BreakStatement): void {
  const target = breakTarget(scope, label?.text);
  if (target === undefined) {
    return;
  }
  const useGoto = label !== undefined || target.kind === "switch";
  if (useGoto && target.end !== undefined) {
    target.usedEnd = true;
    scope.lines.push(...dropsFrom(scope, target.depth), `goto ${target.end};`);
    return;
  }
  scope.lines.push(...dropsFrom(scope, target.depth), "break;");
}

function continueTarget(scope: FunctionScope, label: string | undefined): BreakTarget | undefined {
  return scope.breakTargets.findLast(
    ({ kind, labels }) => kind === "loop" && (label === undefined || labels.includes(label)),
  );
}

function lowerContinue(scope: FunctionScope, { label }: ContinueStatement): void {
  const loop = continueTarget(scope, label?.text);
  if (loop === undefined) {
    return;
  }
  const useGoto = label !== undefined || loop.needsNext === true;
  if (useGoto && loop.next !== undefined) {
    loop.usedNext = true;
    scope.lines.push(...dropsFrom(scope, loop.depth), `goto ${loop.next};`);
    return;
  }
  scope.lines.push(...dropsFrom(scope, loop.depth), "continue;");
}

/* ---- Loops ---- */

function loopTarget(
  scope: FunctionScope,
  labels: readonly string[],
  needsNext: boolean,
): BreakTarget {
  const isLabeled = labels.length > 0;
  return {
    kind: "loop",
    depth: scope.regions.length,
    labels,
    ...(isLabeled && { end: localName(scope, "done") }),
    ...(isLabeled || needsNext ? { next: localName(scope, "next") } : {}),
    ...(needsNext && { needsNext: true as const }),
  };
}

/** Runs `end` after every round, also after a `continue`. */
function lowerRound(
  scope: FunctionScope,
  body: Statement,
  end: readonly string[],
  labels: readonly string[] = [],
): BreakTarget {
  const target = loopTarget(scope, labels, end.length > 0);
  scope.breakTargets.push(target);
  lowerBody(scope, body);
  scope.breakTargets.pop();
  emitNext(scope, target);
  scope.lines.push(...end);
  return target;
}

export function lowerLoopBody(
  scope: FunctionScope,
  body: Statement,
  labels: readonly string[] = [],
): BreakTarget {
  return lowerRound(scope, body, [], labels);
}

/** The code before the body that leaves the loop once the condition is false. */
function loopTest(scope: FunctionScope, condition: Expression | undefined): Captured<string> {
  const { setup, value } = capture(scope, () => (condition ? lowerTest(scope, condition) : ""));
  return setup.length === 0
    ? { setup, value: ungroup(value) }
    : { setup: [...setup, `if (!${group(value)}) break;`], value: "" };
}

function lowerWhile(
  scope: FunctionScope,
  node: WhileStatement,
  labels: readonly string[] = [],
): void {
  const { setup, value } = loopTest(scope, node.expression);
  scope.lines.push(setup.length === 0 ? `while (${value}) {` : "for (;;) {", ...setup);
  const target = lowerLoopBody(scope, node.statement, labels);
  scope.lines.push("}");
  emitEnd(scope, target);
}

function lowerDo(scope: FunctionScope, node: DoStatement, labels: readonly string[] = []): void {
  const { setup, value } = loopTest(scope, node.expression);
  scope.lines.push(setup.length === 0 ? "do {" : "for (;;) {");
  const target = lowerRound(scope, node.statement, setup, labels);
  scope.lines.push(setup.length === 0 ? `} while (${value});` : "}");
  emitEnd(scope, target);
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

function lowerRounds(scope: FunctionScope, node: ForStatement, labels: readonly string[]): void {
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
  const target = isSingle
    ? lowerLoopBody(scope, statement, labels)
    : lowerRound(scope, statement, steps, labels);
  scope.lines.push("}");
  emitEnd(scope, target);
}

function lowerFor(scope: FunctionScope, node: ForStatement, labels: readonly string[] = []): void {
  const { initializer } = node;
  scope.lines.push("{");
  inRegion(scope, "block", node, () => {
    if (initializer !== undefined) {
      inRegion(scope, "statement", initializer, () => lowerForInitializer(scope, initializer));
    }
    checkCounter(scope, node);
    lowerRounds(scope, node, labels);
  });
  scope.lines.push("}");
}

/* ---- Labeled statements ---- */

function lowerLabeledBlock(
  scope: FunctionScope,
  statement: Statement,
  labels: readonly string[],
): void {
  const target: BreakTarget = {
    kind: "block",
    depth: scope.regions.length,
    labels,
    end: localName(scope, "done"),
  };
  scope.breakTargets.push(target);
  lowerStatement(scope, statement);
  scope.breakTargets.pop();
  emitEnd(scope, target);
}

function lowerLabeled(scope: FunctionScope, node: LabeledStatement): void {
  const { labels, statement } = peelLabels(node);
  if (isWhileStatement(statement)) {
    lowerWhile(scope, statement, labels);
  } else if (isDoStatement(statement)) {
    lowerDo(scope, statement, labels);
  } else if (isForStatement(statement)) {
    lowerFor(scope, statement, labels);
  } else if (isForOfStatement(statement)) {
    lowerForOf(scope, statement, labels);
  } else if (isSwitchStatement(statement)) {
    lowerSwitch(scope, statement, labels);
  } else {
    lowerLabeledBlock(scope, statement, labels);
  }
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
  [SyntaxKind.LabeledStatement]: handle(isLabeledStatement, lowerLabeled),
  [SyntaxKind.ReturnStatement]: handle(isReturnStatement, lowerReturn),
  [SyntaxKind.BreakStatement]: handle(isBreakStatement, lowerBreak),
  [SyntaxKind.ContinueStatement]: handle(isContinueStatement, lowerContinue),
  [SyntaxKind.Block]: handle(isBlock, lowerBlock),
  [SyntaxKind.EmptyStatement]: skip,
  [SyntaxKind.FunctionDeclaration]: skip,
  [SyntaxKind.InterfaceDeclaration]: skip,
  [SyntaxKind.TypeAliasDeclaration]: skip,
  [SyntaxKind.EnumDeclaration]: skip,
};

export function lowerStatement(scope: FunctionScope, node: Node): void {
  const lower = STATEMENTS[node.kind];
  if (lower === undefined) {
    fail(scope, node, "this statement cannot be compiled for a microcontroller");
  }
  inRegion(scope, "statement", node, () => lower?.(scope, node));
}
