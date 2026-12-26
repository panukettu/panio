import type { Node } from "typescript/ast";

import type { Analysis, ArraySource, FunctionNode } from "../types.ts";
import { arraySource, changeAt } from "./arrays.ts";
import { type ArrayCall, arrayCallAt, bodyDescendants } from "./callbacks.ts";
import { assignedPointer, resolveRef } from "./refs.ts";
import { canBeSame, projectNodes } from "./resizes.ts";
import { calledFunctions } from "./usage.ts";

/** Everything that runs when an array is sorted with the function. */
function comparisonNodes(analysis: Analysis, compare: FunctionNode): readonly Node[] {
  return [...calledFunctions(analysis, compare)].flatMap((node) =>
    bodyDescendants(analysis.project, node),
  );
}

function reads(analysis: Analysis, node: Node, sorted: ArraySource): boolean {
  const source = arraySource(resolveRef(analysis, node));
  return source !== undefined && canBeSame(analysis, source, sorted);
}

/** How often a comparator runs, and what the array holds meanwhile, differs between Bun and C. */
function checkComparator(analysis: Analysis, { call, receiver }: ArrayCall): void {
  const [argument] = call.arguments;
  const compare = argument && resolveRef(analysis, argument);
  const sorted = arraySource(resolveRef(analysis, receiver));
  if (compare?.kind !== "function" || sorted === undefined) {
    return;
  }
  const nodes = comparisonNodes(analysis, compare.node);
  const change = nodes.find(
    (node) =>
      changeAt(analysis, node) !== undefined || assignedPointer(analysis, node) !== undefined,
  );
  const problem = change ?? nodes.find((node) => reads(analysis, node, sorted));
  if (problem !== undefined) {
    const message =
      change === undefined
        ? "a comparator cannot look at the array while it is sorted; it gets the two elements"
        : "a comparator cannot change arrays: how often it runs is not defined";
    analysis.reporter.error(problem, "UNSUPPORTED", message);
  }
}

export function checkComparators(analysis: Analysis): void {
  for (const node of projectNodes(analysis)) {
    const method = arrayCallAt(analysis.project, node);
    if (method?.method === "sort") {
      checkComparator(analysis, method);
    }
  }
}
