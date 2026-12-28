import { type Expression, type Node, isCallExpression } from "typescript/ast";

import { isArrayNode } from "../ast.ts";
import type { Analysis, ArrayNode, OwnershipModel } from "../types.ts";
import { arraySource, arrayStorage } from "./arrays.ts";
import { arrayCallAt } from "./callbacks.ts";
import { resolveRef, rootOf } from "./refs.ts";
import { projectNodes } from "./resizes.ts";
import { transferAt } from "./transfers.ts";
import { arraysFor } from "./usage.ts";

/** Methods that move elements between slots, for which they have to be in one piece. */
const MOVING_METHODS = new Set(["unshift", "splice", "sort"]);

/** The arrays that an expression can stand for, whatever name they have there. */
function arraysAt(analysis: Analysis, node: Expression): readonly ArrayNode[] {
  const source = arraySource(resolveRef(analysis, node));
  return source === undefined ? [] : arraysFor(analysis.bindings, source);
}

/** Which argument of a method has the bytes that a radio copies right away. */
const SENT_ARGUMENTS: Readonly<Record<string, number>> = { "Ble.set": 0, "UdpSocket.send": 2 };

function sentBytes(analysis: Analysis, node: Node): Expression | undefined {
  const callee = isCallExpression(node) ? resolveRef(analysis, node.expression) : undefined;
  if (!isCallExpression(node) || callee?.kind !== "member") {
    return undefined;
  }
  const root = rootOf(callee);
  const method = root.kind === "instance" ? `${root.className}.${callee.name}` : "";
  const index = SENT_ARGUMENTS[method];
  return index === undefined ? undefined : node.arguments[index];
}

/** Drivers copy whole arrays. */
function transferred(analysis: Analysis, node: Node): readonly Expression[] {
  const { tx, rx } = transferAt(analysis, node) ?? {};
  return [tx, rx, sentBytes(analysis, node)].filter((array) => array !== undefined);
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
  const nodes = projectNodes(analysis);
  const calls = nodes.flatMap((node) => arrayCallAt(analysis.project, node) ?? []);
  const shifted = calls.filter(({ method }) => method === "shift");
  const moved = calls.filter(({ method }) => MOVING_METHODS.has(method));
  const whole = [
    ...moved.map(({ receiver }) => receiver),
    ...nodes.flatMap((node) => transferred(analysis, node)),
  ];
  const inOnePiece = new Set(whole.flatMap((node) => arraysAt(analysis, node)));
  return new Set(
    shifted
      .flatMap(({ receiver }) => arraysAt(analysis, receiver))
      .filter((array) => !inOnePiece.has(array) && isDirect(analysis, ownership, array)),
  );
}
