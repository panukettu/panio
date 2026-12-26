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
import { type NodeHandlers, handle, ownDescendants, unwrap } from "../ast.ts";
import type { FunctionScope, FunctionUnit } from "../types.ts";
import { lowerEffect } from "./assignments.ts";
import { awaitCall } from "./await.ts";
import { checkCounter } from "./counters.ts";
import { lowerAs, lowerCondition, lowerExpression } from "./expressions.ts";
import { lowerForOf } from "./for-of.ts";
import { commonNumber } from "./numbers.ts";
import { isPromiseCall } from "./promises.ts";
import { lowerSwitch } from "./switch.ts";
import { coerce, fail, ungroup } from "./values.ts";
import { lowerVariable } from "./variables.ts";

/** Runs `lower` and returns the lines it added instead of keeping them. */
function capture(scope: FunctionScope, lower: () => void): readonly string[] {
  const start = scope.lines.length;
  lower();
  return scope.lines.splice(start);
}

/* ---- Return ---- */

function returnsNumber({ codegen }: FunctionScope, { node, returns }: FunctionUnit): boolean {
  const fact = codegen.analysis.project.facts.ofFunction.get(node)?.returns;
  return fact?.kind === "number" && returns.kind !== "void";
}

function returnedValue(scope: FunctionScope, node: Node): string {
  const target = unwrap(node);
  const { returns = { kind: "void" } } = scope.unit ?? {};
  if (isPromiseCall(scope.codegen.analysis, target)) {
    const value = awaitCall(scope, target);
    return returns.kind === "void" ? "" : coerce(scope, node, value, returns);
  }
  if (returns.kind === "void") {
    lowerEffect(scope, target);
    return "";
  }
  return lowerAs(scope, target, returns);
}

function pushReturn(scope: FunctionScope, value: string): void {
  if (scope.unit?.suspends === true) {
    scope.lines.push(...(value === "" ? [] : [`f->ret = ${value};`]), "return PANIO_POLL_READY;");
  } else {
    scope.lines.push(value === "" ? "return;" : `return ${ungroup(value)};`);
  }
}

/** `settleReturns` fills in the value, whose cast depends on everything the function returns. */
function returnNumber(scope: FunctionScope, node: Node): void {
  const target = unwrap(node);
  const isPromise = isPromiseCall(scope.codegen.analysis, target);
  const value = isPromise ? awaitCall(scope, target) : lowerExpression(scope, target);
  scope.returned.push({ node, value, line: scope.lines.length });
  pushReturn(scope, "0");
}

export function lowerReturnValue(scope: FunctionScope, node: Node | undefined): void {
  if (node !== undefined && scope.unit !== undefined && returnsNumber(scope, scope.unit)) {
    returnNumber(scope, node);
  } else {
    pushReturn(scope, node === undefined ? "" : returnedValue(scope, node));
  }
}

/** Gives a function that returns plain numbers the size that holds all of them. */
export function settleReturns(scope: FunctionScope, unit: FunctionUnit): FunctionUnit {
  const { returned, lines } = scope;
  const common = commonNumber(returned.map(({ value }) => value));
  const returns = common.name === "f32" ? unit.returns : common;
  const start = unit.suspends ? "f->ret =" : "return";
  for (const { node, value, line } of returned) {
    lines[line] = `${start} ${ungroup(coerce(scope, node, value, returns))};`;
  }
  return returned.length === 0 ? unit : { ...unit, returns };
}

/* ---- Branches ---- */

/** The statements of a block without braces of its own. */
export function lowerBody(scope: FunctionScope, node: Statement): void {
  for (const statement of isBlock(node) ? node.statements : [node]) {
    lowerStatement(scope, statement);
  }
}

function lowerIf(scope: FunctionScope, node: IfStatement): void {
  scope.lines.push(`if (${ungroup(lowerCondition(scope, node.expression))}) {`);
  lowerBody(scope, node.thenStatement);
  if (node.elseStatement !== undefined) {
    scope.lines.push("} else {");
    lowerBody(scope, node.elseStatement);
  }
  scope.lines.push("}");
}

function lowerBreak(scope: FunctionScope, node: BreakStatement): void {
  if (scope.breakTargets.at(-1) === "switch") {
    fail(scope, node, "`break` must be the last statement of a `case`");
  }
  scope.lines.push("break;");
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
  scope.breakTargets.push("loop");
  lowerBody(scope, body);
  scope.breakTargets.pop();
}

function lowerWhile(scope: FunctionScope, node: WhileStatement): void {
  checkBlocking(scope, node, node.expression);
  let condition = "";
  const setup = capture(scope, () => {
    condition = lowerCondition(scope, node.expression);
  });
  if (setup.length === 0) {
    scope.lines.push(`while (${ungroup(condition)}) {`);
  } else {
    scope.lines.push("for (;;) {", ...setup, `if (!${condition}) break;`);
  }
  lowerLoopBody(scope, node.statement);
  scope.lines.push("}");
}

function lowerDo(scope: FunctionScope, node: DoStatement): void {
  checkBlocking(scope, node, node.expression);
  scope.lines.push("do {");
  lowerLoopBody(scope, node.statement);
  scope.lines.push(`} while (${ungroup(lowerCondition(scope, node.expression))});`);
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

function lowerIncrement(scope: FunctionScope, node: Expression | undefined): string {
  const lines = node ? capture(scope, () => lowerEffect(scope, node)) : [];
  const [step = "", ...rest] = lines;
  if (node !== undefined && rest.length > 0) {
    fail(scope, node, "the update of a `for` loop must be a single assignment or call");
  }
  return step.replace(/;$/u, "");
}

function lowerFor(scope: FunctionScope, node: ForStatement): void {
  const { initializer, condition, incrementor, statement } = node;
  checkBlocking(scope, node, condition);
  scope.lines.push("{");
  if (initializer !== undefined) {
    lowerForInitializer(scope, initializer);
  }
  checkCounter(scope, node);
  const test = condition ? ungroup(lowerCondition(scope, condition)) : "";
  const step = lowerIncrement(scope, incrementor);
  scope.lines.push(`for (; ${test}; ${step}) {`);
  lowerLoopBody(scope, statement);
  scope.lines.push("}", "}");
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
  [SyntaxKind.ReturnStatement]: handle(
    isReturnStatement,
    (scope, { expression }: ReturnStatement) => lowerReturnValue(scope, expression),
  ),
  [SyntaxKind.BreakStatement]: handle(isBreakStatement, lowerBreak),
  [SyntaxKind.ContinueStatement]: ({ lines }) => {
    lines.push("continue;");
  },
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
  lower?.(scope, node);
}
