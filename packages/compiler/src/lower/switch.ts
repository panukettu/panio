import {
  type CaseOrDefaultClause,
  type Expression,
  type Statement,
  type SwitchStatement,
  isBlock,
  isBreakStatement,
  isCaseClause,
} from "typescript/ast";

import { BOOL, declare } from "../ctypes.ts";
import type { Expr, FunctionScope } from "../types.ts";
import { compareValues, lowerExpression } from "./expressions.ts";
import { lowerStatement } from "./statements.ts";
import { capture, chooseCode, localName, plain, ungroup } from "./values.ts";

/** Cases that share a body. */
export interface CaseGroup {
  /** Empty for `default`. */
  readonly tests: readonly Expression[];
  readonly body: readonly Statement[];
}

function clauseBody(statements: readonly Statement[]): readonly Statement[] {
  const [first] = statements;
  const last = statements.at(-1);
  if (last !== undefined && isBreakStatement(last)) {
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
      branches.push({ tests: isDefault ? [] : tests, body: clauseBody([...clause.statements]) });
      tests = [];
      isDefault = false;
    }
  }
  return branches;
}

function lowerBranch(scope: FunctionScope, group: CaseGroup | undefined): void {
  for (const statement of group?.body ?? []) {
    lowerStatement(scope, statement);
  }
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
  const operands = { left: subject, right: lowerExpression(scope, test) };
  const isEqual = compareValues(scope, test, "==", operands).code;
  if (others.length === 0) {
    return isEqual;
  }
  const rest = capture(scope, () => lowerTests(scope, subject, others));
  return rest.setup.length === 0
    ? `(${isEqual} || ${rest.value})`
    : chooseCode(scope, BOOL, isEqual, plain("true"), rest);
}

/** Every `case` goes into the `else` of the one before, where its tests can have lines of their own. */
function lowerCases(
  scope: FunctionScope,
  subject: Expr,
  [group, ...others]: readonly CaseGroup[],
  fallback: CaseGroup | undefined,
): void {
  if (group === undefined) {
    lowerBranch(scope, fallback);
    return;
  }
  scope.lines.push(`if (${ungroup(lowerTests(scope, subject, group.tests))}) {`);
  lowerBranch(scope, group);
  const rest = capture(scope, () => lowerCases(scope, subject, others, fallback)).setup;
  scope.lines.push(...(rest.length === 0 ? [] : ["} else {", ...rest]), "}");
}

/**
 * Becomes an `if` chain: the `case` labels where a task resumes belong to the `switch` over its
 * state, so no other `switch` may enclose them.
 */
export function lowerSwitch(scope: FunctionScope, node: SwitchStatement): void {
  const { code, type } = lowerExpression(scope, node.expression);
  const subject = { code: localName(scope, "subject"), type };
  scope.lines.push("{", `${declare(type, subject.code)} = ${code};`, `(void)${subject.code};`);
  scope.breakTargets.push({ kind: "switch" });
  const groups = branchesOf([...node.caseBlock.clauses]);
  const cases = groups.filter(({ tests }) => tests.length > 0);
  const fallback = groups.find(({ tests }) => tests.length === 0);
  lowerCases(scope, subject, cases, fallback);
  scope.breakTargets.pop();
  scope.lines.push("}");
}
