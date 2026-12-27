import type { BleValueType } from "@0xp/panio/hal";
import type { NewExpression, Node } from "typescript/ast";

import type {
  Analysis,
  BleChar,
  BleDevice,
  BoundChar,
  Device,
  HttpServerDevice,
  ProgramDevice,
  RadioDevice,
  RadioKind,
  Ref,
} from "../types.ts";
import {
  type DeviceContext,
  type OptionContext,
  argument,
  boolOption,
  choice,
  constant,
  deviceBase,
  intOption,
  literalAt,
  option,
} from "./options.ts";
import { type Entry, entryOf, propertyKey, resolveRef } from "./refs.ts";

const RADIO_NAMES: Readonly<Record<RadioKind, string>> = { wifi: "Wi-Fi", ble: "BLE" };

/** With its NUL, a buffer has to fit the `uint16_t` capacities of the HAL. */
const MAX_BUFFER_BYTES = 0xff_fe;

const UUID = /^(?:[\dA-Fa-f]{4}|[\dA-Fa-f]{8}(?:-[\dA-Fa-f]{4}){3}-[\dA-Fa-f]{12})$/u;
const MAX_CHARS = 16;
/** What one packet carries at the usual maximum MTU of 247. */
const MAX_TEXT_BYTES = 244;
/** What the HALs reserve for the values of all characteristics. */
const MAX_VALUE_BYTES = 1024;
/** What fits a scan response. */
const MAX_NAME_BYTES = 29;
const VALUE_TYPES: readonly BleValueType[] = ["bool", "u32", "i32", "f32", "text"];

export function isRadioDevice(device: ProgramDevice): device is RadioDevice | HttpServerDevice {
  return device.kind === "Wifi" || device.kind === "Ble" || device.kind === "HttpServer";
}

function checkRadio(context: DeviceContext, radio: RadioKind): void {
  const { analysis, node } = context;
  const { board } = analysis.project;
  const source = argument(context, 0);
  const ref = source && resolveRef(analysis, source);
  if (!board.wireless.includes(radio)) {
    const message = `${board.name} has no ${RADIO_NAMES[radio]} radio`;
    analysis.reporter.error(node, "NO_RADIO", message);
  } else if (source !== undefined && !(ref?.kind === "radio" && ref.radio === radio)) {
    const message = `the radio must be written as \`board.${radio}\``;
    analysis.reporter.error(source, "NOT_CONSTANT", message);
  }
}

export function buildWifi(context: DeviceContext): Device {
  checkRadio(context, "wifi");
  const size = { min: 1, max: MAX_BUFFER_BYTES };
  return {
    ...deviceBase(context, []),
    kind: "Wifi",
    rxBytes: intOption(context, { ...size, key: "rxBufferSize", fallback: 512 }),
    txBytes: intOption(context, { ...size, key: "txBufferSize", fallback: 256 }),
    urlBytes: intOption(context, { ...size, key: "urlBufferSize", fallback: 256 }),
  };
}

export function buildHttpServer(context: DeviceContext): HttpServerDevice {
  checkRadio(context, "wifi");
  const buffer = { min: 256, max: 65_535 };
  return {
    ...deviceBase(context, []),
    kind: "HttpServer",
    port: intOption(context, { key: "port", min: 0, max: 65_535, fallback: 80 }),
    maxConnections: intOption(context, { key: "maxConnections", min: 1, max: 8, fallback: 4 }),
    rxBufferSize: intOption(context, { ...buffer, key: "rxBufferSize", fallback: 2048 }),
    txBufferSize: intOption(context, { ...buffer, key: "txBufferSize", fallback: 1024 }),
  };
}

function textOption(
  context: OptionContext,
  key: string,
  isValid: (text: string) => boolean,
  rule: string,
): string {
  const node = option(context, key);
  const value = constant(context, node);
  const text = typeof value === "string" ? value : "";
  if (node !== undefined && value !== undefined && !isValid(text)) {
    context.analysis.reporter.error(node, "DEVICE_OPTION", `\`${key}\` must be ${rule}`);
  }
  return text;
}

function uuidOption(context: OptionContext, key: string): string {
  const rule = "4 hex digits or a full 8-4-4-4-12 UUID";
  return textOption(context, key, (text) => UUID.test(text), rule);
}

function valueBytes(context: OptionContext, type: BleValueType): number {
  if (type === "text") {
    return intOption(context, { key: "maxLength", fallback: 20, min: 1, max: MAX_TEXT_BYTES });
  }
  return type === "bool" ? 1 : 4;
}

function buildChar(
  analysis: Analysis,
  { name, value }: Entry,
  id: number,
  service: string,
): BleChar {
  const key = propertyKey(name);
  if (key === undefined) {
    analysis.reporter.error(name, "NOT_CONSTANT", "characteristics must have plain names");
  }
  const options = literalAt(analysis, value, `characteristic \`${key ?? id}\``);
  const context = { analysis, options };
  const type = choice(context, "type", VALUE_TYPES) ?? "u32";
  return {
    id,
    name: key ?? "",
    uuid: uuidOption(context, "uuid"),
    serviceUuid: option(context, "service") ? uuidOption(context, "service") : service,
    type,
    maxLength: valueBytes(context, type),
    read: boolOption(context, "read", true),
    write: boolOption(context, "write", false),
    notify: boolOption(context, "notify", false),
  };
}

function checkCharLimits({ reporter }: Analysis, node: Node, chars: readonly BleChar[]): void {
  if (chars.length > MAX_CHARS) {
    const message = `${chars.length} characteristics exceed the ${MAX_CHARS} that a device can have`;
    reporter.error(node, "LIMIT_EXCEEDED", message);
  }
  let bytes = 0;
  for (const { maxLength } of chars) {
    bytes += maxLength;
  }
  if (bytes > MAX_VALUE_BYTES) {
    const message = `${bytes} bytes of characteristic values exceed the ${MAX_VALUE_BYTES} that a device can have`;
    reporter.error(node, "LIMIT_EXCEEDED", message);
  }
}

function buildChars(context: DeviceContext, service: string): readonly BleChar[] {
  const { analysis, node } = context;
  const table = option(context, "characteristics");
  const literal = table && literalAt(analysis, table, "`characteristics`");
  const entries = [...(literal?.properties ?? [])].flatMap((property) => entryOf(property) ?? []);
  const chars = entries.map((entry, id) => buildChar(analysis, entry, id, service));
  checkCharLimits(analysis, table ?? node, chars);
  return chars;
}

function isDeviceName(text: string): boolean {
  const { length } = new TextEncoder().encode(text);
  return length > 0 && length <= MAX_NAME_BYTES;
}

export function buildBle(context: DeviceContext): Device {
  checkRadio(context, "ble");
  return {
    ...deviceBase(context, []),
    kind: "Ble",
    advertisedName: textOption(context, "name", isDeviceName, `1 to ${MAX_NAME_BYTES} bytes long`),
    chars: buildChars(context, uuidOption(context, "service")),
  };
}

export function checkSingleRadios({ reporter }: Analysis, devices: readonly ProgramDevice[]): void {
  for (const kind of ["Wifi", "Ble", "HttpServer"]) {
    const [, ...extra] = devices.filter((device) => device.kind === kind);
    for (const { node } of extra) {
      const message = `a program has at most one \`${kind}\` device`;
      reporter.error(node, "PROGRAM_SHAPE", message);
    }
  }
}

function charsOwner(devices: ReadonlyMap<NewExpression, Device>, ref: Ref): BleDevice | undefined {
  if (ref.kind !== "member" || ref.name !== "chars" || ref.owner.kind !== "instance") {
    return undefined;
  }
  const device = devices.get(ref.owner.node);
  return device?.kind === "Ble" ? device : undefined;
}

/** The characteristic that `<ble>.chars.<name>` refers to. */
export function boundChar(
  devices: ReadonlyMap<NewExpression, Device>,
  ref: Ref,
): BoundChar | undefined {
  if (ref.kind !== "member") {
    return undefined;
  }
  const device = charsOwner(devices, ref.owner);
  const char = device?.chars.find(({ name }) => name === ref.name);
  return device && char && { device, char };
}
