import {
  type CallExpression,
  type Expression,
  type Node,
  isCallExpression,
  isPropertyAccessExpression,
} from "typescript/ast";

import type { Analysis } from "../types.ts";
import { resolveRef } from "./refs.ts";

/** The arrays that a method takes, in the order of its parameters. */
type TransferShape = readonly ("tx" | "rx")[];

const TRANSFERS: Readonly<Record<string, Readonly<Record<string, TransferShape>>>> = {
  I2cDevice: { write: ["tx"], read: ["rx"], writeRead: ["tx", "rx"] },
  SpiDevice: { write: ["tx"], transfer: ["tx", "rx"] },
};

const METHODS = new Set(Object.values(TRANSFERS).flatMap((methods) => Object.keys(methods)));

/** A call that sends the bytes of one array, fills another one, or both. */
export interface BusTransfer {
  readonly call: CallExpression;
  readonly method: string;
  readonly tx: Expression | undefined;
  readonly rx: Expression | undefined;
}

function shapeOf(
  analysis: Analysis,
  { expression }: CallExpression,
  method: string,
): TransferShape | undefined {
  const callee = METHODS.has(method) ? resolveRef(analysis, expression) : undefined;
  const owner = callee?.kind === "member" ? callee.owner : undefined;
  return owner?.kind === "instance" ? TRANSFERS[owner.className]?.[method] : undefined;
}

export function transferAt(analysis: Analysis, node: Node): BusTransfer | undefined {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  const method = node.expression.name.text;
  const shape = shapeOf(analysis, node, method);
  return (
    shape && {
      call: node,
      method,
      tx: node.arguments[shape.indexOf("tx")],
      rx: node.arguments[shape.indexOf("rx")],
    }
  );
}
