import type { BleValueType } from "@0xp/panio/hal";
import {
  type CallExpression,
  type NewExpression,
  type Node,
  type ParameterDeclaration,
  isCallExpression,
  isComputedPropertyName,
} from "typescript/ast";

import { isString } from "../ctypes.ts";
import { RX_FRAMING_BYTES, TX_FRAMING_BYTES } from "../drivers/structs.ts";
import { unalias } from "../scope.ts";
import type {
  Analysis,
  BleChar,
  BleDevice,
  BoundChar,
  Device,
  HttpServerDevice,
  ProgramDevice,
  RadioKind,
  Ref,
  TypeFact,
} from "../types.ts";
import { evaluate } from "./constants.ts";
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
import { registrationMethod } from "./program.ts";
import { type Entry, entryOf, isUndefinedName, propertyKey, resolveRef, rootOf } from "./refs.ts";

const RADIO_NAMES: Readonly<Record<RadioKind, string>> = { wifi: "Wi-Fi", ble: "BLE" };

/** With its NUL, a buffer has to fit the `uint16_t` capacities of the HAL. */
const MAX_BUFFER_BYTES = 0xff_fe;
/** The buffers of a server have to fit them together with their framing. */
const MAX_SERVER_RX_BYTES = 0xff_ff - RX_FRAMING_BYTES;
const MAX_SERVER_TX_BYTES = 0xff_ff - TX_FRAMING_BYTES;

const UUID = /^(?:[\dA-Fa-f]{4}|[\dA-Fa-f]{8}(?:-[\dA-Fa-f]{4}){3}-[\dA-Fa-f]{12})$/u;
const MAX_CHARS = 16;
/** What one packet carries at the usual maximum MTU of 247. */
const MAX_LENGTH = 244;
/** What the HALs reserve for the values of all characteristics. */
const MAX_VALUE_BYTES = 1024;
/** What fits a scan response. */
const MAX_NAME_BYTES = 29;
const VALUE_TYPES: readonly BleValueType[] = ["bool", "u32", "i32", "f32", "text", "bytes"];

/** What `PANIO_UDP_MAX_SLOTS` says. */
const MAX_UDP_SOCKETS = 4;

const RADIO_KINDS: ReadonlySet<ProgramDevice["kind"]> = new Set([
  "Wifi",
  "Ble",
  "BleCentral",
  "HttpServer",
  "UdpSocket",
]);

export function isRadioDevice({ kind }: ProgramDevice): boolean {
  return RADIO_KINDS.has(kind);
}

/** Whether `ref` is the radio itself, or the `Wifi` device for it. */
function isRadio(ref: Ref | undefined, radio: RadioKind): boolean {
  const isDevice = ref?.kind === "instance" && ref.className === "Wifi" && radio === "wifi";
  return isDevice || (ref?.kind === "radio" && ref.radio === radio);
}

function checkRadio(context: DeviceContext, radio: RadioKind): void {
  const { analysis, node } = context;
  const { board } = analysis.project;
  const source = argument(context, 0);
  const ref = source && resolveRef(analysis, source);
  if (!board.wireless.includes(radio)) {
    const message = `${board.name} has no ${RADIO_NAMES[radio]} radio`;
    analysis.reporter.error(node, "NO_RADIO", message);
  } else if (source !== undefined && !isRadio(ref, radio)) {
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

function validApText(field: "SSID" | "password", size: number): boolean {
  return field === "SSID" ? size >= 1 && size <= 32 : size === 0 || (size >= 8 && size <= 63);
}

function checkApText(analysis: Analysis, node: Node | undefined, field: "SSID" | "password"): void {
  const value = node && evaluate(analysis, node);
  if (!node || typeof value !== "string") {
    return;
  }
  const size = new TextEncoder().encode(value).length;
  if (!validApText(field, size)) {
    const range = field === "SSID" ? "1..32" : "0 or 8..63";
    analysis.reporter.error(
      node,
      "DEVICE_OPTION",
      `access point ${field} must be ${range} UTF-8 bytes`,
    );
  }
}

/** A property in an object literal, or in one that `node` names. */
function namedEntry(analysis: Analysis, node: Node, name: string): Entry | undefined {
  const options = resolveRef(analysis, unalias(analysis.project, node));
  if (options?.kind !== "record") {
    return undefined;
  }
  for (const property of options.node.properties) {
    const entry = entryOf(property);
    if (entry && optionName(analysis, entry) === name) {
      return entry;
    }
  }
  return undefined;
}

/** The value of a property in an object literal, or in one that `node` names. */
export function namedOption(analysis: Analysis, node: Node, name: string): Node | undefined {
  return namedEntry(analysis, node, name)?.value;
}

export function optionName(analysis: Analysis, { name }: Entry) {
  return isComputedPropertyName(name) ? evaluate(analysis, name.expression) : propertyKey(name);
}

export function checkStartAp(analysis: Analysis, call: CallExpression): void {
  const [ssid, password, options] = call.arguments;
  checkApText(analysis, ssid, "SSID");
  checkApText(analysis, password, "password");
  const node = options && namedOption(analysis, options, "channel");
  const channel = node && evaluate(analysis, node);
  if (
    node &&
    typeof channel === "number" &&
    (!Number.isInteger(channel) || channel < 1 || channel > 13)
  ) {
    analysis.reporter.error(
      node,
      "DEVICE_OPTION",
      "access point channel must be an integer in 1..13",
    );
  }
}

export function buildHttpServer(context: DeviceContext): HttpServerDevice {
  checkRadio(context, "wifi");
  for (const property of context.options?.properties ?? []) {
    const name = entryOf(property)?.name;
    if (name && isComputedPropertyName(name)) {
      context.analysis.reporter.error(
        name,
        "NOT_CONSTANT",
        "HttpServer options must have plain names",
      );
    }
  }
  return {
    ...deviceBase(context, []),
    kind: "HttpServer",
    port: intOption(context, { key: "port", min: 0, max: 65_535, fallback: 80 }),
    maxConnections: intOption(context, { key: "maxConnections", min: 1, max: 8, fallback: 4 }),
    rxBufferSize: intOption(context, {
      key: "rxBufferSize",
      min: 256,
      max: MAX_SERVER_RX_BYTES,
      fallback: 2048,
    }),
    txBufferSize: intOption(context, {
      key: "txBufferSize",
      min: 256,
      max: MAX_SERVER_TX_BYTES,
      fallback: 1024,
    }),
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
  if (type === "text" || type === "bytes") {
    return intOption(context, { key: "maxLength", fallback: 20, min: 1, max: MAX_LENGTH });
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

export function buildUdpSocket(context: DeviceContext): Device {
  checkRadio(context, "wifi");
  return {
    ...deviceBase(context, []),
    kind: "UdpSocket",
    port: intOption(context, { key: "port", min: 0, max: 65_535, fallback: 0 }),
    maxPacketSize: intOption(context, { key: "maxPacketSize", min: 1, max: 1472, fallback: 512 }),
    queueDepth: intOption(context, { key: "queueDepth", min: 1, max: 8, fallback: 4 }),
  };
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

export function buildBleCentral(context: DeviceContext): Device {
  checkRadio(context, "ble");
  return { ...deviceBase(context, []), kind: "BleCentral" };
}

/** The most results that a scan keeps; `undefined` if the source does not tell. */
export function scanLimit(analysis: Analysis, call: CallExpression): number | undefined {
  const [, node] = call.arguments;
  const isOmitted = node === undefined || isUndefinedName(analysis, node);
  const limit = isOmitted ? 16 : evaluate(analysis, node);
  const isValid = typeof limit === "number" && Number.isInteger(limit);
  return isValid && limit >= 0 && limit <= 0xff ? limit : undefined;
}

export function checkSingleRadios({ reporter }: Analysis, devices: readonly ProgramDevice[]): void {
  for (const kind of ["Wifi", "Ble", "BleCentral", "HttpServer"]) {
    const [, ...extra] = devices.filter((device) => device.kind === kind);
    for (const { node } of extra) {
      const message = `a program has at most one \`${kind}\` device`;
      reporter.error(node, "PROGRAM_SHAPE", message);
    }
  }
}

export function checkSockets({ reporter }: Analysis, devices: readonly ProgramDevice[]): void {
  const sockets = devices.filter(({ kind }) => kind === "UdpSocket");
  for (const { node } of sockets.slice(MAX_UDP_SOCKETS)) {
    const message = `a program has at most ${MAX_UDP_SOCKETS} \`UdpSocket\` devices`;
    reporter.error(node, "LIMIT_EXCEEDED", message);
  }
}

function charsOwner(devices: ReadonlyMap<NewExpression, Device>, ref: Ref): BleDevice | undefined {
  if (ref.kind !== "member" || ref.name !== "chars" || ref.owner.kind !== "instance") {
    return undefined;
  }
  const device = devices.get(ref.owner.node);
  return device?.kind === "Ble" ? device : undefined;
}

/** What the `get` of a characteristic gives, if `callee` is one. */
function readValue(
  { project }: Analysis,
  call: CallExpression,
  callee: Ref | undefined,
): TypeFact | undefined {
  const root = callee?.kind === "member" && callee.name === "get" ? rootOf(callee) : undefined;
  const isRead = root?.kind === "instance" && root.className === "Ble";
  return isRead ? project.facts.ofNode.get(call) : undefined;
}

/** Whether `callee` is the `get` of a characteristic with bytes, which copies them for each call. */
export function readsBytes(
  analysis: Analysis,
  call: CallExpression,
  callee: Ref | undefined,
): boolean {
  return readValue(analysis, call, callee)?.kind === "sequence";
}

/** Where the options of a `Ble` describe the characteristic that `owner` refers to. */
function charEntry(analysis: Analysis, owner: Ref): Entry | undefined {
  const root = rootOf(owner);
  const options = root.kind === "instance" ? root.node.arguments?.[1] : undefined;
  const table = options && namedOption(analysis, options, "characteristics");
  return table && owner.kind === "member" ? namedEntry(analysis, table, owner.name) : undefined;
}

/** The characteristic that `node` reads the text of, which the next call replaces. */
export function charText(analysis: Analysis, node: Node): Entry["node"] | undefined {
  if (!isCallExpression(node)) {
    return undefined;
  }
  const callee = resolveRef(analysis, node.expression);
  const value = readValue(analysis, node, callee);
  return callee?.kind === "member" && value !== undefined && isString(value)
    ? charEntry(analysis, callee.owner)?.node
    : undefined;
}

function payloadOf(analysis: Analysis, node: CallExpression): ParameterDeclaration | undefined {
  const [, argument] = node.arguments;
  const handler =
    argument && registrationMethod(analysis, node) === "on"
      ? resolveRef(analysis, argument)
      : undefined;
  return handler?.kind === "function" ? handler.node.parameters[0] : undefined;
}

/** Whether `node` registers a handler that takes the bytes of a write. */
export function passesPayload(analysis: Analysis, node: CallExpression): boolean {
  const parameter = payloadOf(analysis, node);
  const fact = parameter && analysis.project.facts.ofNode.get(parameter.name);
  return fact?.kind === "sequence";
}

/** The text of a write in the handler that `node` registers, which the next run replaces. */
export function writtenText(analysis: Analysis, node: Node): ParameterDeclaration | undefined {
  const parameter = isCallExpression(node) ? payloadOf(analysis, node) : undefined;
  const fact = parameter && analysis.project.facts.ofNode.get(parameter.name);
  return fact && isString(fact) ? parameter : undefined;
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
