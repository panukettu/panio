import {
  type CaseOrDefaultClause,
  type Expression,
  type Statement,
  type SwitchStatement,
  isBlock,
  isBreakStatement,
  isCaseClause,
  type Node,
} from "tsrs/ast";

import { isPure } from "../analysis/constants.ts";
import { BOOL, countsUsers, declare } from "../ctypes.ts";
import type { BreakTarget, Expr, FunctionScope, CType } from "../types.ts";
import { compareValues, lowerExpression } from "./expressions.ts";
import { defineOwned, putValue } from "./managed.ts";
import { inRegion, openRegion, testInRegion } from "./regions.ts";
import { emitEnd, lowerStatement } from "./statements.ts";
import { capture, chooseCode, localName, plain, ungroup } from "./values.ts";

/** Cases that share a body. */
export interface CaseGroup {
  /** Empty for a `default` without a `case` next to it. */
  readonly tests: readonly Expression[];
  readonly isDefault: boolean;
  readonly body: readonly Statement[];
}

function clauseBody(statements: readonly Statement[]): readonly Statement[] {
  const [first] = statements;
  const last = statements.at(-1);
  if (last !== undefined && isBreakStatement(last) && last.label === undefined) {
    return clauseBody(statements.slice(0, -1));
  }
  return statements.length === 1 && first !== undefined && isBlock(first)
    ? clauseBody([...first.statements])
    : statements;
}

/** Empty cases fall through to the next one; TypeScript rejects any other fallthrough. */
export function branchesOf(clauses: readonly CaseOrDefaultClause[]): readonly CaseGroup[] {
  const branches: CaseGroup[] = [];
  let tests: Expression[] = [];
  let isDefault = false;
  for (const [index, clause] of clauses.entries()) {
    isDefault ||= !isCaseClause(clause);
    tests.push(...(isCaseClause(clause) ? [clause.expression] : []));
    if (clause.statements.length > 0 || index === clauses.length - 1) {
      branches.push({ tests, isDefault, body: clauseBody([...clause.statements]) });
      tests = [];
      isDefault = false;
    }
  }
  return branches;
}

function lowerBranch(scope: FunctionScope, group: CaseGroup | undefined): void {
  const [first] = group?.body ?? [];
  if (first === undefined) {
    return;
  }
  inRegion(scope, "block", first.parent, () => {
    for (const statement of group?.body ?? []) {
      lowerStatement(scope, statement);
    }
  });
}

/** Whether the subject equals one of `tests`, each of which only runs if those before it failed. */
function lowerTests(
  scope: FunctionScope,
  subject: Expr,
  [test, ...others]: readonly Expression[],
): string {
  if (test === undefined) {
    return "false";
  }
  const isEqual = testInRegion(scope, test, () => {
    const operands = { left: subject, right: lowerExpression(scope, test) };
    return compareValues(scope, test, "==", operands).code;
  });
  if (others.length === 0) {
    return isEqual;
  }
  const rest = capture(scope, () => lowerTests(scope, subject, others));
  return rest.setup.length === 0
    ? `(${isEqual} || ${rest.value})`
    : chooseCode(scope, BOOL, isEqual, plain("true"), rest);
}

/** The last group runs whether one of its tests holds or not, so only their effects count. */
function lowerLast(scope: FunctionScope, subject: Expr, group: CaseGroup): void {
  if (!group.tests.every((test) => isPure(scope.codegen.analysis, test))) {
    scope.lines.push(`(void)${lowerTests(scope, subject, group.tests)};`);
  }
  lowerBranch(scope, group);
}

/**
 * Every `case` goes into the `else` of the one before, where its tests can have lines of their own.
 * After the last one, `otherwise` runs, which goes back to a `default` that had tests itself.
 */
function lowerCases(
  scope: FunctionScope,
  subject: Expr,
  [group, ...others]: readonly CaseGroup[],
  otherwise: () => void,
): void {
  if (group === undefined) {
    otherwise();
    return;
  }
  if (group.isDefault && others.length === 0) {
    lowerLast(scope, subject, group);
    return;
  }
  const label = group.isDefault ? localName(scope, "other") : undefined;
  const next = label === undefined ? otherwise : () => scope.lines.push(`goto ${label};`);
  scope.lines.push(
    `if (${ungroup(lowerTests(scope, subject, group.tests))}) {`,
    ...(label === undefined ? [] : [`${label}:;`]),
  );
  lowerBranch(scope, group);
  const rest = capture(scope, () => lowerCases(scope, subject, others, next)).setup;
  scope.lines.push(...(rest.length === 0 ? [] : ["} else {", ...rest]), "}");
}

/** A string has to stay until the last `case` is compared with it. */
function subjectVariable(scope: FunctionScope, type: CType): string {
  return countsUsers(scope.codegen.analysis, type)
    ? defineOwned(scope, "block", { name: "subject", type, isCounted: true })
    : localName(scope, "subject");
}

function storeSubject(
  { codegen }: FunctionScope,
  node: Node,
  { type, code }: Expr,
  value: string,
): readonly string[] {
  return countsUsers(codegen.analysis, type)
    ? [`${putValue(codegen, code, { node, type, value })};`]
    : [`${declare(type, code)} = ${value};`, `(void)${code};`];
}

function lowerClauses(
  scope: FunctionScope,
  subject: Expr,
  clauses: readonly CaseOrDefaultClause[],
  labels: readonly string[],
): void {
  const target: BreakTarget = {
    kind: "switch",
    depth: scope.regions.length,
    labels,
    end: localName(scope, "done"),
  };
  scope.breakTargets.push(target);
  const groups = branchesOf(clauses);
  const cases = groups.filter(({ tests }) => tests.length > 0);
  const fallback = groups.find(({ isDefault }) => isDefault);
  lowerCases(scope, subject, cases, () => lowerBranch(scope, fallback));
  scope.breakTargets.pop();
  emitEnd(scope, target);
}

/**
 * Becomes an `if` chain: the `case` labels where a task resumes belong to the `switch` over its
 * state, so no other `switch` may enclose them.
 */
export function lowerSwitch(
  scope: FunctionScope,
  node: SwitchStatement,
  labels: readonly string[] = [],
): void {
  const { expression } = node;
  const { value, drops } = openRegion(scope, "statement", expression, () =>
    lowerExpression(scope, expression),
  );
  const { code, type } = value;
  const subject = { code: subjectVariable(scope, type), type };
  scope.lines.push("{", ...storeSubject(scope, node, subject, code), ...drops);
  lowerClauses(scope, subject, [...node.caseBlock.clauses], labels);
  scope.lines.push("}");
}
