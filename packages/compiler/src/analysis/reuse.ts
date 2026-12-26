import {
  type BinaryExpression,
  type CallExpression,
  type Node,
  SyntaxKind,
  isBinaryExpression,
} from "typescript/ast";

import { contains, containsAwait, isArrayNode, isFunctionNode, outermost } from "../ast.ts";
import type { Analysis, ArrayNode, ArrayPointer } from "../types.ts";
import { arraySource, isFusedFilter } from "./arrays.ts";
import { type ArrayCall, IN_PLACE_METHODS, arrayCallAt, bodyDescendants } from "./callbacks.ts";
import { assignedPointer, resolveRef } from "./refs.ts";
import { isElided } from "./results.ts";
import { functionsWithin, referenceAt } from "./usage.ts";

/** Methods whose result fits where their array is, since it never has more elements. */
const REUSING_METHODS = new Set(["map", "filter", "slice"]);

/* ---- Arrays without a name ---- */

function methodOn({ project }: Analysis, node: Node): ArrayCall | undefined {
  const receiver = outermost(node);
  const call = arrayCallAt(project, receiver.parent.parent);
  return call?.receiver === receiver ? call : undefined;
}

/** Whether the caller of the function has the room for what becomes of the array. */
function isBuiltOutside(analysis: Analysis, node: CallExpression): boolean {
  const next = nextMethod(analysis, node);
  return isElided(analysis, node) || (next !== undefined && isBuiltOutside(analysis, next));
}

/** Whether what the method makes of the array `node` goes to the same kind of memory, and fits there. */
function canTakeOver(analysis: Analysis, node: ArrayNode, { call, method }: ArrayCall): boolean {
  const onHeap = analysis.heap?.arrays;
  return (
    REUSING_METHODS.has(method) &&
    !isFusedFilter(analysis, call) &&
    onHeap?.has(node) === onHeap?.has(call) &&
    (method !== "slice" || !isBuiltOutside(analysis, call))
  );
}

/**
 * The method that makes another array of the new one that `node` results in, before any name can stand
 * for it. A caller only has room for what `slice` leaves.
 */
export function nextMethod(analysis: Analysis, node: ArrayNode): CallExpression | undefined {
  let next = isArrayNode(node) ? undefined : methodOn(analysis, node);
  while (next !== undefined && IN_PLACE_METHODS.has(next.method)) {
    next = methodOn(analysis, next.call);
  }
  return next && canTakeOver(analysis, node, next) ? next.call : undefined;
}

/** The array without a name that the method `node` makes its result of. */
export function reusedArray(analysis: Analysis, node: ArrayNode): ArrayNode | undefined {
  const method = arrayCallAt(analysis.project, node);
  const made = method && resolveRef(analysis, method.receiver);
  return made?.kind === "array" && nextMethod(analysis, made.node) === node ? made.node : undefined;
}

/* ---- Arrays that a statement replaces ---- */

/** The `xs = ...` whose value `node` is a part of. */
function assignmentAround(
  analysis: Analysis,
  node: Node,
  target: ArrayPointer,
): BinaryExpression | undefined {
  let current = node;
  while (current.kind !== SyntaxKind.SourceFile && !isFunctionNode(current)) {
    if (isBinaryExpression(current) && assignedPointer(analysis, current) === target) {
      return contains(current.right, node) ? current : undefined;
    }
    current = current.parent;
  }
  return undefined;
}

/** Everything that runs for the value of `node`, also in other functions. */
function codeOf(analysis: Analysis, node: Node): readonly Node[] {
  const roots = [node, ...functionsWithin(analysis, node)];
  return [node, ...roots.flatMap((root) => bodyDescendants(analysis.project, root))];
}

/**
 * Whether `name` gets another array before any code reads the one that `method` is called on through
 * it again. Everything else that knows the array counts as one of its users.
 */
export function isReplacedAfter(
  analysis: Analysis,
  { call, method, receiver }: ArrayCall,
  name: ArrayPointer,
): boolean {
  const assignment = assignmentAround(analysis, call, name);
  if (assignment === undefined || containsAwait(assignment)) {
    return false;
  }
  const readBefore = [receiver, ...(method === "slice" ? call.arguments : [])];
  return codeOf(analysis, assignment.right)
    .filter((node) => arraySource(referenceAt(analysis, node)) === name)
    .every((node) => readBefore.some((before) => contains(before, node)));
}
