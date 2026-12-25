import {
  type CaseOrDefaultClause,
  type Expression,
  type Statement,
  type SwitchStatement,
  isBlock,
  isBreakStatement,
  isCaseClause,
} from "typescript/ast";

import { declare } from "../ctypes.ts";
import type { Expr, FunctionScope } from "../types.ts";
import { compareValues, lowerExpression } from "./expressions.ts";
import { lowerStatement } from "./statements.ts";
import { localName, ungroup } from "./values.ts";

/** Cases that share a body. */
interface Branch {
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
function branchesOf(clauses: readonly CaseOrDefaultClause[]): readonly Branch[] {
  const branches: Branch[] = [];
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

function lowerBranch(scope: FunctionScope, { body }: Branch): void {
  for (const statement of body) {
    lowerStatement(scope, statement);
  }
}

function lowerTests(scope: FunctionScope, subject: Expr, tests: readonly Expression[]): string {
  const codes = tests.map((test) => {
    const operands = { left: subject, right: lowerExpression(scope, test) };
    return compareValues(scope, test, "==", operands).code;
  });
  return ungroup(codes.join(" || "));
}

function lowerBranches(scope: FunctionScope, subject: Expr, branches: readonly Branch[]): void {
  const cases = branches.filter(({ tests }) => tests.length > 0);
  const fallback = branches.find(({ tests }) => tests.length === 0);
  for (const [index, branch] of cases.entries()) {
    const keyword = index === 0 ? "if" : "} else if";
    scope.lines.push(`${keyword} (${lowerTests(scope, subject, branch.tests)}) {`);
    lowerBranch(scope, branch);
  }
  if (fallback !== undefined) {
    scope.lines.push(cases.length === 0 ? "{" : "} else {");
    lowerBranch(scope, fallback);
  }
  scope.lines.push(...(branches.length === 0 ? [] : ["}"]));
}

/**
 * Becomes an `if` chain: the `case` labels where a task resumes belong to the `switch` over its
 * state, so no other `switch` may enclose them.
 */
export function lowerSwitch(scope: FunctionScope, node: SwitchStatement): void {
  const { code, type } = lowerExpression(scope, node.expression);
  const subject = { code: localName(scope, "subject"), type };
  scope.lines.push("{", `${declare(type, subject.code)} = ${code};`, `(void)${subject.code};`);
  scope.breakTargets.push("switch");
  lowerBranches(scope, subject, branchesOf([...node.caseBlock.clauses]));
  scope.breakTargets.pop();
  scope.lines.push("}");
}
