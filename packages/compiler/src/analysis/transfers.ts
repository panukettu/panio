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

/** The bytes that a method sends or fills, and where they are in a chip or on a card. */
type TransferShape = readonly ("at" | "tx" | "rx")[];

const TRANSFERS: Readonly<Record<string, Readonly<Record<string, TransferShape>>>> = {
  I2cDevice: { write: ["tx"], read: ["rx"], writeRead: ["tx", "rx"] },
  SpiDevice: { write: ["tx"], transfer: ["tx", "rx"] },
  UdpSocket: { recv: ["rx"] },
  AT24C32: { write: ["at", "tx"], read: ["at", "rx"] },
  DS1307: { writeRam: ["at", "tx"], readRam: ["at", "rx"] },
  ShiftOut: { write: ["tx"] },
  ShiftIn: { read: ["rx"] },
  Camera: { capture: ["rx"] },
  SdCard: { read: ["at", "rx"], write: ["at", "tx"], append: ["at", "tx"] },
};

/** Devices without a bus, whose transfers are over before anything else can run. */
const IMMEDIATE = new Set(["ShiftOut", "ShiftIn"]);

const METHODS = new Set(Object.values(TRANSFERS).flatMap((methods) => Object.keys(methods)));

/** A call that sends the bytes of one array or a text, fills another array, or both. */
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

/** A method whose result stays in the device until any task calls it again. */
interface KeepingMethod {
  readonly className: string;
  readonly method: string;
}

function keepingDevice(
  analysis: Analysis,
  node: Node,
  { className, method }: KeepingMethod,
): NewExpression | undefined {
  const isRead =
    isCallExpression(node) &&
    isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === method;
  const device = isRead ? calledDevice(analysis, node) : undefined;
  return device?.className === className ? device.node : undefined;
}

/** The device that `node` reads a list of. */
export function listDevice(analysis: Analysis, node: Node): NewExpression | undefined {
  return keepingDevice(analysis, node, { className: "FUSB302", method: "readCapabilities" });
}

/** The card that `node` reads a text of. */
export function textDevice(analysis: Analysis, node: Node): NewExpression | undefined {
  return keepingDevice(analysis, node, { className: "SdCard", method: "readText" });
}
