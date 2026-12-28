import {
  type CallExpression,
  type Expression,
  type NewExpression,
  type Node,
  isCallExpression,
  isPropertyAccessExpression,
} from "typescript/ast";

import type { Analysis, InstanceRef } from "../types.ts";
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
  /** Where the program creates the device. */
  readonly device: NewExpression;
  readonly method: string;
  readonly at: Expression | undefined;
  readonly tx: Expression | undefined;
  readonly rx: Expression | undefined;
  /** Whether other handlers can run before it is over. */
  readonly waits: boolean;
}

/** The device that `node` calls a method of. */
function calledDevice(analysis: Analysis, { expression }: CallExpression): InstanceRef | undefined {
  const callee = resolveRef(analysis, expression);
  const owner = callee?.kind === "member" ? callee.owner : undefined;
  return owner?.kind === "instance" ? owner : undefined;
}

/** The UDP socket that `node` waits for, whose next packet replaces the sender of this one. */
export function packetSocket(analysis: Analysis, node: Node): NewExpression | undefined {
  const transfer = transferAt(analysis, node);
  return transfer?.method === "recv" ? transfer.device : undefined;
}

export function transferAt(analysis: Analysis, node: Node): BusTransfer | undefined {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  const method = node.expression.name.text;
  const device = METHODS.has(method) ? calledDevice(analysis, node) : undefined;
  const shape = device && TRANSFERS[device.className]?.[method];
  return (
    shape && {
      call: node,
      device: device.node,
      method,
      at: node.arguments[shape.indexOf("at")],
      tx: node.arguments[shape.indexOf("tx")],
      rx: node.arguments[shape.indexOf("rx")],
      waits: !IMMEDIATE.has(device.className),
    }
  );
}

/** The device that `node` reads a list of, which it keeps until any task reads the next one. */
export function listDevice(analysis: Analysis, node: Node): NewExpression | undefined {
  const isRead =
    isCallExpression(node) &&
    isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "readCapabilities";
  const device = isRead ? calledDevice(analysis, node) : undefined;
  return device?.className === "FUSB302" ? device.node : undefined;
}
