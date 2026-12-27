import { type BoardId, isBoardId } from "#boards";

import {
  type DetectedPort,
  type EventDecoders,
  type EventFields,
  type EventOf,
  FLASH_STAGES,
  type FieldReader,
  type FlasherCommand,
  type FlasherEvent,
  type FlasherEventType,
  type FlasherResult,
  PORT_KINDS,
  PROTOCOL_ERROR_CODES,
} from "./types.ts";

const MAX_USB_ID = 0xff_ff;

const DECODERS: EventDecoders = {
  ports: (fields) => ({ type: "ports", ports: list(fields, "ports").map(decodePort) }),
  progress: (fields) => ({
    type: "progress",
    stage: oneOf(fields, "stage", FLASH_STAGES),
    percent: integer(fields, "percent", 100),
    message: text(fields, "message"),
  }),
  flash_complete: (fields) => ({
    type: "flash_complete",
    bytes: integer(fields, "bytes"),
    durationMs: integer(fields, "durationMs"),
    port: text(fields, "port"),
  }),
  serial_state: (fields) => ({
    type: "serial_state",
    connected: flag(fields, "connected"),
    port: text(fields, "port"),
  }),
  serial_data: (fields) => ({
    type: "serial_data",
    timestampMs: integer(fields, "timestampMs"),
    line: text(fields, "line"),
  }),
  reset_complete: (fields) => ({ type: "reset_complete", port: text(fields, "port") }),
  version: (fields) => ({ type: "version", version: text(fields, "version") }),
  error: (fields) => ({
    type: "error",
    code: oneOf(fields, "code", PROTOCOL_ERROR_CODES),
    message: text(fields, "message"),
  }),
  done: (fields) => ({ type: "done", ok: flag(fields, "ok") }),
};

export function encodeCommand(command: FlasherCommand): string {
  return `${JSON.stringify(command)}\n`;
}

export function parseEvent(line: string): FlasherResult<FlasherEvent> {
  try {
    return { ok: true, value: decodeEvent(JSON.parse(line)) };
  } catch (error) {
    const message = `malformed flasher event ${JSON.stringify(line)}: ${String(error)}`;
    return { ok: false, code: "PROTOCOL_ERROR", message };
  }
}

export function isEvent<T extends FlasherEventType>(
  event: FlasherEvent,
  type: T,
): event is EventOf<T> {
  return event.type === type;
}

function decodeEvent(value: unknown): FlasherEvent {
  const fields = toFields(value);
  const type = text(fields, "type");
  if (!isEventType(type)) {
    throw new TypeError(`unknown event type "${type}"`);
  }
  return DECODERS[type](fields);
}

function decodePort(value: unknown): DetectedPort {
  const fields = toFields(value);
  return {
    port: text(fields, "port"),
    kind: oneOf(fields, "kind", PORT_KINDS),
    vid: nullable(fields, "vid", usbId),
    pid: nullable(fields, "pid", usbId),
    manufacturer: nullable(fields, "manufacturer", text),
    product: nullable(fields, "product", text),
    serialNumber: nullable(fields, "serialNumber", text),
    boardHints: decodeBoardHints(fields),
  };
}

function decodeBoardHints(fields: EventFields): readonly BoardId[] {
  const hints = list(fields, "boardHints");
  if (!hints.every((hint) => typeof hint === "string")) {
    throw new TypeError('"boardHints" must contain only strings');
  }
  return hints.filter(isBoardId);
}

function isEventType(type: string): type is FlasherEventType {
  return Object.hasOwn(DECODERS, type);
}

function isFields(value: unknown): value is EventFields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toFields(value: unknown): EventFields {
  if (!isFields(value)) {
    throw new TypeError("expected a JSON object");
  }
  return value;
}

function text(fields: EventFields, name: string): string {
  const value = fields[name];
  if (typeof value !== "string") {
    throw new TypeError(`"${name}" must be a string`);
  }
  return value;
}

function flag(fields: EventFields, name: string): boolean {
  const value = fields[name];
  if (typeof value !== "boolean") {
    throw new TypeError(`"${name}" must be a boolean`);
  }
  return value;
}

function integer(fields: EventFields, name: string, max = Number.MAX_SAFE_INTEGER): number {
  const value = fields[name];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new TypeError(`"${name}" must be an integer from 0 to ${max}`);
  }
  return value;
}

function usbId(fields: EventFields, name: string): number {
  return integer(fields, name, MAX_USB_ID);
}

function list(fields: EventFields, name: string): readonly unknown[] {
  const value = fields[name];
  if (!Array.isArray(value)) {
    throw new TypeError(`"${name}" must be an array`);
  }
  return value;
}

function oneOf<T extends string>(fields: EventFields, name: string, allowed: readonly T[]): T {
  const match = allowed.find((candidate) => candidate === fields[name]);
  if (match === undefined) {
    throw new TypeError(`"${name}" must be one of ${allowed.join(", ")}`);
  }
  return match;
}

function nullable<T>(fields: EventFields, name: string, read: FieldReader<T>): T | null {
  return fields[name] === null ? null : read(fields, name);
}
