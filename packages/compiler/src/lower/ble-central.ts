import type { CallExpression, Node } from "typescript/ast";

import { scanLimit } from "../analysis/radios.ts";
import { BOOL, CHAR, DURATION, U8 } from "../ctypes.ts";
import {
  ADDRESS_BYTES,
  bleConnectOp,
  bleGetOp,
  blePutOp,
  bleScanOp,
  scanResult,
} from "../drivers/central-structs.ts";
import { bytes, struct } from "../drivers/structs.ts";
import type {
  ArrayView,
  BleCentralDevice,
  CType,
  Expr,
  FunctionScope,
  StructType,
  TextPart,
} from "../types.ts";
import { childFrame } from "./await.ts";
import { calledValue } from "./calls.ts";
import { isMissing } from "./devices.ts";
import { lengthOf } from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import {
  awaitDriver,
  constantText,
  deviceText,
  finishReceiving,
  finishSending,
  formatText,
  receivingData,
  resultType,
  sendingData,
} from "./hal-calls.ts";
import { heapPlace } from "./items.ts";
import { heapCall } from "./managed.ts";
import { checkOperandOrder } from "./order.ts";
import { lowerTimeout } from "./sockets.ts";
import { lowerParts } from "./text.ts";
import { dataOf, filledArray, sentArray } from "./transfers.ts";
import { INVALID, temporary } from "./values.ts";

const SCAN_MS = "5000u";
const CONNECT_MS = "10000u";
const NO_TIMEOUT = "UINT32_MAX";

/** One more than the longest UUID needs, so that a longer text is not cut to a valid one. */
const UUID_TEXT_BYTES = 38;

/* ---- Scans ---- */

/** The fields of a result that have the same form in the HAL. */
const PLAIN_FIELDS = [".addrType = raw->addr_type", ".rssi = raw->rssi"];

function listElement({ codegen }: FunctionScope): StructType {
  const { structs, facts } = codegen.analysis.project;
  return scanResult(structs, facts.text);
}

/** Without a heap, the list and the addresses belong to the device. */
function borrowList(
  scope: FunctionScope,
  call: Node,
  { cName }: BleCentralDevice,
  op: string,
): void {
  const { name } = listElement(scope);
  const header = `{raw->addr, ${ADDRESS_BYTES}, ${ADDRESS_BYTES}, 0, PANIO_ARR_UNWATCHED}`;
  const text = `.name = ${deviceText(scope, call, "raw->name")}`;
  const fields = [`.addr = &${cName}.addrs[i]`, ...PLAIN_FIELDS, text];
  scope.lines.push(
    `for (uint8_t i = 0; ${op}.result.ok && i < ${op}.count; i++) {`,
    `panio_ble_scan_result_t *raw = &${cName}.found[i];`,
    `${cName}.addrs[i] = (panio_array_u8_t)${header};`,
    `${cName}.list.data[i] = (${name}){${fields.join(", ")}};`,
    "}",
    `${cName}.list.length = ${op}.count;`,
    `${op}.result.value = &${cName}.list;`,
  );
}

/** With a heap, the program gets a list of its own, whose results own their addresses and names. */
function copyList(scope: FunctionScope, call: Node, { cName }: BleCentralDevice, op: string): void {
  const { codegen } = scope;
  const place = heapPlace(codegen, call);
  const element = listElement(scope);
  const list = `${op}.result.value`;
  scope.lines.push(
    `${list} = NULL;`,
    `if (${op}.result.ok) {`,
    `${heapCall(codegen, "renew", element, [`&${list}`, place])};`,
    `(void)${heapCall(codegen, "extend", element, [list, `${op}.count`, place])};`,
    `for (uint8_t i = 0; i < ${op}.count; i++) {`,
    `const panio_ble_scan_result_t *raw = &${cName}.found[i];`,
    "panio_array_u8_t *addr = NULL;",
    `${heapCall(codegen, "renew", U8, ["&addr", place])};`,
    `(void)${heapCall(codegen, "extend", U8, ["addr", String(ADDRESS_BYTES), place])};`,
    `memcpy(addr->data, raw->addr, ${ADDRESS_BYTES});`,
    `${list}->data[i].addr = addr;`,
    `${list}->data[i].addrType = raw->addr_type;`,
    `${list}->data[i].rssi = raw->rssi;`,
    `${list}->data[i].name = ${deviceText(scope, call, "raw->name")};`,
    "}",
    "}",
  );
}

/** How many results a scan keeps. */
function checkedLimit({ codegen }: FunctionScope, call: CallExpression): number | undefined {
  const { analysis } = codegen;
  const limit = scanLimit(analysis, call);
  if (limit === undefined) {
    const message =
      "`maxResults` must be a constant integer in 0..255, for which the program reserves memory";
    analysis.reporter.error(call.arguments[1] ?? call, "NOT_CONSTANT", message);
  }
  return limit;
}

function awaitScan(scope: FunctionScope, call: CallExpression, device: BleCentralDevice): Expr {
  const { heap, project } = scope.codegen.analysis;
  const limit = checkedLimit(scope, call);
  if (limit === undefined) {
    return INVALID;
  }
  const type = bleScanOp(project.structs, project.facts.text);
  const ms = lowerTimeout(scope, call.arguments[0], SCAN_MS);
  const op = childFrame(scope, "ble_scan", type);
  scope.lines.push(`${op} = (${type.name}){.duration_ms = ${ms}, .cap = ${limit}};`);
  awaitDriver(scope, call, "panio_ble_scan", [`&${device.cName}`, `&${op}`]);
  const keep = heap === undefined ? borrowList : copyList;
  keep(scope, call, device, op);
  return calledValue(scope, { code: `${op}.result`, type: resultType(type) });
}

/* ---- Connections ---- */

/** An address that is missing when the program runs has no bytes to copy. */
function copyAddress(scope: FunctionScope, view: ArrayView, op: string): void {
  const copy = `memcpy(${op}.addr, ${dataOf(view)}, ${ADDRESS_BYTES});`;
  const isSized = lengthOf(view) === String(ADDRESS_BYTES);
  scope.lines.push(isSized ? copy : `if (${lengthOf(view)} == ${ADDRESS_BYTES}) ${copy}`);
}

function connectTo(
  scope: FunctionScope,
  call: Node,
  addr: ArrayView,
  settings: readonly string[],
): Expr {
  const type = bleConnectOp(scope.codegen.analysis.project.structs);
  const op = childFrame(scope, "ble_connect", type);
  scope.lines.push(`${op} = (${type.name}){${settings.join(", ")}};`);
  copyAddress(scope, addr, op);
  awaitDriver(scope, call, "panio_ble_connect", [`&${op}`]);
  return { code: `${op}.result`, type: resultType(type) };
}

function awaitConnect(scope: FunctionScope, call: CallExpression): Expr {
  const [addr = call, addrType, timeout] = call.arguments;
  checkOperandOrder(scope, call, [...call.arguments]);
  const view = sentArray(scope, addr);
  if (view === undefined) {
    return INVALID;
  }
  const kind = isMissing(scope, addrType) ? "0" : lowerAs(scope, addrType, U8);
  const ms = lowerTimeout(scope, timeout, CONNECT_MS);
  return connectTo(scope, call, view, [`.timeout_ms = ${ms}`, `.addr_type = ${kind}`]);
}

/* ---- Characteristics ---- */

/** The array and the settings of an operation, and what runs when it is done. */
interface Payload {
  readonly fn: string;
  readonly type: StructType;
  readonly fields: readonly string[];
  readonly finish: (op: string) => void;
}

/** Keeps a value for as long as the texts are formatted, which use the memory of the frame. */
function settled(scope: FunctionScope, name: string, type: CType, value: string): string {
  const kept = temporary(scope, name, type);
  scope.lines.push(`${kept} = ${value};`);
  return kept;
}

function writtenData(scope: FunctionScope, call: CallExpression): Payload | undefined {
  const [data = call, withResponse] = call.arguments.slice(2);
  const view = sentArray(scope, data);
  if (view === undefined) {
    return undefined;
  }
  const response = isMissing(scope, withResponse) ? "true" : lowerAs(scope, withResponse, BOOL);
  const flag = settled(scope, "response", BOOL, response);
  const { structs } = scope.codegen.analysis.project;
  const bytesSent = [`.data = ${sendingData(scope, call, view)}`, `.len = ${lengthOf(view)}`];
  return {
    fn: "panio_ble_write",
    type: blePutOp(structs),
    fields: [...bytesSent, `.with_response = ${flag}`],
    finish: (op) => {
      finishSending(scope, view, `${op}.data`);
    },
  };
}

/** A value that is too long still fills the array, so `len` counts what got there. */
function readData(
  scope: FunctionScope,
  call: CallExpression,
  isNotified: boolean,
): Payload | undefined {
  const [into = call, timeout] = call.arguments.slice(2);
  const view = filledArray(scope, into);
  if (view === undefined) {
    return undefined;
  }
  const ms = isNotified
    ? settled(scope, "ms", DURATION, lowerTimeout(scope, timeout, NO_TIMEOUT))
    : "0";
  const { structs } = scope.codegen.analysis.project;
  const data = [`.data = ${receivingData(scope, call, view)}`, `.cap = ${lengthOf(view)}`];
  return {
    fn: isNotified ? "panio_ble_subscribe" : "panio_ble_read",
    type: bleGetOp(structs),
    fields: [...data, `.timeout_ms = ${ms}`],
    finish: (op) => {
      finishReceiving(scope, view, { data: `${op}.data`, length: `${op}.len` });
    },
  };
}

function payloadOf(scope: FunctionScope, call: CallExpression, name: string): Payload | undefined {
  return name === "write" ? writtenData(scope, call) : readData(scope, call, name === "subscribe");
}

/** A UUID that stands in the frame, unless the source knows it. */
interface Uuid {
  readonly field: "service_uuid" | "char_uuid";
  readonly constant: string | undefined;
  readonly parts: readonly TextPart[];
}

const UUID_FIELDS = ["service_uuid", "char_uuid"] as const;

function lowerUuids(scope: FunctionScope, call: CallExpression): readonly Uuid[] {
  return UUID_FIELDS.map((field, index) => {
    const node = call.arguments[index] ?? call;
    const constant = constantText(scope, node);
    return { field, constant, parts: constant === undefined ? lowerParts(scope, node) : [] };
  });
}

/** The operation and the UUIDs that it points to, which have to outlive the step of the task. */
function centralFrame(scope: FunctionScope, type: StructType, uuids: readonly Uuid[]): string {
  const dynamic = uuids.filter(({ constant }) => constant === undefined).map(({ field }) => field);
  const buffers = dynamic.map((field) => [field, bytes(UUID_TEXT_BYTES, CHAR)] as const);
  const stem = [type.name.replace(/^panio_|_t$/gu, ""), ...dynamic, "frame"].join("_");
  return childFrame(scope, stem, struct(stem, { op: type, ...Object.fromEntries(buffers) }));
}

function uuidField(scope: FunctionScope, frame: string, { field, constant, parts }: Uuid): string {
  if (constant !== undefined) {
    return `.${field} = ${constant}`;
  }
  const chars = `${frame}.${field}`;
  return `.${field} = ${formatText(scope, parts, { chars })} ? "" : ${chars}`;
}

/** The parts come before the array: an `await` in them would lose what is computed for that. */
function awaitCharacteristic(scope: FunctionScope, call: CallExpression, name: string): Expr {
  checkOperandOrder(scope, call, [...call.arguments]);
  const uuids = lowerUuids(scope, call);
  const payload = payloadOf(scope, call, name);
  if (payload === undefined) {
    return INVALID;
  }
  const { fn, type, fields, finish } = payload;
  const frame = centralFrame(scope, type, uuids);
  const texts = uuids.map((uuid) => uuidField(scope, frame, uuid));
  scope.lines.push(`${frame}.op = (${type.name}){${[...texts, ...fields].join(", ")}};`);
  awaitDriver(scope, call, fn, [`&${frame}.op`]);
  finish(`${frame}.op`);
  return { code: `${frame}.op.result`, type: resultType(type) };
}

export function awaitCentral(
  scope: FunctionScope,
  call: CallExpression,
  device: BleCentralDevice,
  name: string,
): Expr | undefined {
  switch (name) {
    case "scan": {
      return awaitScan(scope, call, device);
    }
    case "connect": {
      return awaitConnect(scope, call);
    }
    case "read":
    case "write":
    case "subscribe": {
      return awaitCharacteristic(scope, call, name);
    }
    default: {
      return undefined;
    }
  }
}
