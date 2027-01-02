import {
  type CallExpression,
  type Expression,
  type NewExpression,
  type Node,
  isCallExpression,
} from "tsrs/ast";

import { isMemberNode, unwrap } from "../ast.ts";
import type { Analysis, InstanceRef } from "../types.ts";
import { accessKey, resolveRef } from "./refs.ts";

/** The array that a method sends or fills, and where its bytes are in a chip or on a card. */
type TransferShape = readonly ("at" | "tx" | "rx" | "other")[];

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
  Pulse: { tx: ["tx"], rx: ["other", "rx"], txRx: ["tx", "other", "rx"] },
  AudioInput: { read: ["rx"] },
  AudioOutput: { write: ["tx"] },
  BleCentral: {
    read: ["other", "other", "rx"],
    write: ["other", "other", "tx"],
    subscribe: ["other", "other", "rx"],
  },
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
export function calledDevice(
  analysis: Analysis,
  { expression }: CallExpression,
): InstanceRef | undefined {
  const callee = resolveRef(analysis, expression);
  const owner = callee?.kind === "member" ? callee.owner : undefined;
  return owner?.kind === "instance" ? owner : undefined;
}

/** The UDP socket that `node` waits for, whose next packet replaces the sender of this one. */
export function packetSocket(analysis: Analysis, node: Node): NewExpression | undefined {
  const transfer = transferAt(analysis, node);
  return transfer?.method === "recv" ? transfer.device : undefined;
}

function calledMethod(analysis: Analysis, node: Node): string | undefined {
  if (!isCallExpression(node)) {
    return undefined;
  }
  const callee = unwrap(node.expression);
  return isMemberNode(callee) ? accessKey(analysis, callee) : undefined;
}

export function transferAt(analysis: Analysis, node: Node): BusTransfer | undefined {
  const method = calledMethod(analysis, node);
  if (!isCallExpression(node) || method === undefined || !METHODS.has(method)) {
    return undefined;
  }
  const device = calledDevice(analysis, node);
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

/** The methods whose result stays in the device until any task calls them again, by its class. */
type KeepingMethods = Readonly<Record<string, string>>;

const LISTS: KeepingMethods = { FUSB302: "readCapabilities", BleCentral: "scan" };
const TEXTS: KeepingMethods = { SdCard: "readText" };

function keepingDevice(
  analysis: Analysis,
  node: Node,
  methods: KeepingMethods,
): NewExpression | undefined {
  const method = calledMethod(analysis, node);
  const isRead =
    isCallExpression(node) && method !== undefined && Object.values(methods).includes(method);
  const device = isRead ? calledDevice(analysis, node) : undefined;
  return device !== undefined && methods[device.className] === method ? device.node : undefined;
}

/** The device that `node` reads a list of. */
export function listDevice(analysis: Analysis, node: Node): NewExpression | undefined {
  return keepingDevice(analysis, node, LISTS);
}

/** The card that `node` reads a text of. */
export function textDevice(analysis: Analysis, node: Node): NewExpression | undefined {
  return keepingDevice(analysis, node, TEXTS);
}

/** The UART that `node` reads a line of. */
export function lineDevice(analysis: Analysis, node: Node): NewExpression | undefined {
  return keepingDevice(analysis, node, { Uart: "readLine" });
}

/** The buffers of a `Wifi` radio that keep a text until the next call replaces it. */
export type RadioText = "wifiIp" | "wifiAp" | "wifiHttp";

const RADIO_TEXTS: Readonly<Record<string, RadioText>> = {
  apIp: "wifiAp",
  connect: "wifiIp",
  httpGet: "wifiHttp",
  httpPost: "wifiHttp",
  ip: "wifiIp",
  startAp: "wifiAp",
};

/** The radio buffer that `node` gets a text from, which the next call replaces. */
export function radioText(analysis: Analysis, node: Node): RadioText | undefined {
  const method = calledMethod(analysis, node);
  const kind = method === undefined ? undefined : RADIO_TEXTS[method];
  const device =
    isCallExpression(node) && kind !== undefined ? calledDevice(analysis, node) : undefined;
  return device?.className === "Wifi" ? kind : undefined;
}

/** The BLE radio that `node` scans with, which finds names. */
export function scanDevice(analysis: Analysis, node: Node): NewExpression | undefined {
  return keepingDevice(analysis, node, { BleCentral: "scan" });
}
