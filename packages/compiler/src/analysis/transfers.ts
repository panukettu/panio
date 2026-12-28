import {
  type CallExpression,
  type Expression,
  type Node,
  isCallExpression,
  isPropertyAccessExpression,
} from "typescript/ast";

import type { Analysis } from "../types.ts";
import { resolveRef } from "./refs.ts";

/** The arrays that a method sends or fills, and where their bytes are in the memory of a chip. */
type TransferShape = readonly ("at" | "tx" | "rx")[];

const TRANSFERS: Readonly<Record<string, Readonly<Record<string, TransferShape>>>> = {
  I2cDevice: { write: ["tx"], read: ["rx"], writeRead: ["tx", "rx"] },
  SpiDevice: { write: ["tx"], transfer: ["tx", "rx"] },
  UdpSocket: { recv: ["rx"] },
  AT24C32: { write: ["at", "tx"], read: ["at", "rx"] },
  DS1307: { writeRam: ["at", "tx"], readRam: ["at", "rx"] },
  ShiftOut: { write: ["tx"] },
  ShiftIn: { read: ["rx"] },
};

/** Devices without a bus, whose transfers are over before anything else can run. */
const IMMEDIATE = new Set(["ShiftOut", "ShiftIn"]);

const METHODS = new Set(Object.values(TRANSFERS).flatMap((methods) => Object.keys(methods)));

/** A call that sends the bytes of one array, fills another one, or both. */
export interface BusTransfer {
  readonly call: CallExpression;
  readonly method: string;
  readonly at: Expression | undefined;
  readonly tx: Expression | undefined;
  readonly rx: Expression | undefined;
  /** Whether other handlers can run before it is over. */
  readonly waits: boolean;
}

/** The class of the device that `node` calls a method of. */
function calledClass(analysis: Analysis, { expression }: CallExpression): string | undefined {
  const callee = resolveRef(analysis, expression);
  const owner = callee?.kind === "member" ? callee.owner : undefined;
  return owner?.kind === "instance" ? owner.className : undefined;
}

/** Whether `node` waits for a UDP packet, whose sender the next one replaces. */
export function receivesPacket(analysis: Analysis, node: Node): boolean {
  return transferAt(analysis, node)?.method === "recv";
}

export function transferAt(analysis: Analysis, node: Node): BusTransfer | undefined {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  const method = node.expression.name.text;
  const className = METHODS.has(method) ? calledClass(analysis, node) : undefined;
  const shape = className === undefined ? undefined : TRANSFERS[className]?.[method];
  return (
    shape && {
      call: node,
      method,
      at: node.arguments[shape.indexOf("at")],
      tx: node.arguments[shape.indexOf("tx")],
      rx: node.arguments[shape.indexOf("rx")],
      waits: !IMMEDIATE.has(className ?? ""),
    }
  );
}

/** Whether `node` reads a list that the device keeps until it reads the next one. */
export function readsList(analysis: Analysis, node: Node): boolean {
  return (
    isCallExpression(node) &&
    isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "readCapabilities" &&
    calledClass(analysis, node) === "FUSB302"
  );
}
