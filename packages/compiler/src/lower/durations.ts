import { type Node, isConditionalExpression } from "typescript/ast";

import { evaluate } from "../analysis/constants.ts";
import { reportDuration } from "../analysis/program.ts";
import { unwrap } from "../ast.ts";
import { DURATION } from "../ctypes.ts";
import type { Analysis, FunctionScope } from "../types.ts";
import { lowerAs } from "./expressions.ts";
import { nullishOperands } from "./optionals.ts";

/** The expressions that `node` chooses from. */
function choicesOf(node: Node): readonly Node[] {
  const target = unwrap(node);
  const choices = isConditionalExpression(target)
    ? [target.whenTrue, target.whenFalse]
    : nullishOperands(target);
  return choices.length === 1 ? choices : choices.flatMap(choicesOf);
}

/** Reports each constant zero that `node` can be, for a place that has to wait. */
export function checkWait(analysis: Analysis, node: Node): void {
  for (const choice of choicesOf(node)) {
    const value = evaluate(analysis, choice);
    if (typeof value === "object" && value.kind === "duration" && value.us === 0) {
      reportDuration(analysis, choice);
    }
  }
}

/** The milliseconds that a program waits. */
export function lowerWait(scope: FunctionScope, node: Node): string {
  checkWait(scope.codegen.analysis, node);
  return lowerAs(scope, node, DURATION);
}
