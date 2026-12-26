import { isArrayNode } from "../ast.ts";
import type { Analysis, ArrayNode, OwnershipModel } from "../types.ts";
import { arraySource, arrayStorage } from "./arrays.ts";
import { type ArrayCall, arrayCallAt } from "./callbacks.ts";
import { resolveRef } from "./refs.ts";
import { projectNodes } from "./resizes.ts";
import { arraysFor } from "./usage.ts";

/** Methods that move elements between slots, for which they have to be in one piece. */
const MOVING_METHODS = new Set(["unshift", "splice", "sort"]);

/** The array that a method changes, whatever name it has there. */
function changedArrays(analysis: Analysis, { receiver }: ArrayCall): readonly ArrayNode[] {
  const source = arraySource(resolveRef(analysis, receiver));
  return source === undefined ? [] : arraysFor(analysis.bindings, source);
}

/** Whether all code that uses the array knows it by itself, instead of getting its header. */
function isDirect(analysis: Analysis, { passedArrays }: OwnershipModel, array: ArrayNode): boolean {
  const isCreatedHere = isArrayNode(array) || arrayCallAt(analysis.project, array) !== undefined;
  return (
    isCreatedHere &&
    arrayStorage(analysis, array) === "static" &&
    !passedArrays.has(array) &&
    analysis.heap?.shared.has(array) !== true
  );
}

/** Arrays that lose elements at the front, which then only moves the index of the first one. */
export function ringArrays(analysis: Analysis, ownership: OwnershipModel): ReadonlySet<ArrayNode> {
  const calls = projectNodes(analysis).flatMap((node) => arrayCallAt(analysis.project, node) ?? []);
  const shifted = calls.filter(({ method }) => method === "shift");
  const moved = calls.filter(({ method }) => MOVING_METHODS.has(method));
  const inOnePiece = new Set(moved.flatMap((call) => changedArrays(analysis, call)));
  return new Set(
    shifted
      .flatMap((call) => changedArrays(analysis, call))
      .filter((array) => !inOnePiece.has(array) && isDirect(analysis, ownership, array)),
  );
}
