import type { CallExpression, Node } from "typescript/ast";

import { arraySource } from "../analysis/arrays.ts";
import { evaluate } from "../analysis/constants.ts";
import { MAX_TEXT_BYTES, textLimit } from "../analysis/hal-devices.ts";
import { resolveRef } from "../analysis/refs.ts";
import { isFileText, isText } from "../analysis/texts.ts";
import { unwrap } from "../ast.ts";
import { BOOL, CHAR, I32, SYMBOL, U16, VOID, isManaged, isSlice, resultOf } from "../ctypes.ts";
import {
  SD_PATH_BYTES,
  SD_TEXT_BYTES,
  cameraOp,
  sdOp,
  sdReadOp,
  sdStatOp,
  sdTextOp,
  sdWriteOp,
} from "../drivers/hal-structs.ts";
import { bytes, struct } from "../drivers/structs.ts";
import type {
  ArrayView,
  CType,
  CameraDevice,
  Expr,
  FunctionScope,
  ScalarType,
  SdCardDevice,
  StructRegistry,
  StructType,
  TextTarget,
} from "../types.ts";
import { awaitWhile, childFrame } from "./await.ts";
import { calledValue, saturate } from "./calls.ts";
import { lengthOf, markChange } from "./elements.ts";
import { lowerAs, lowerExpression } from "./expressions.ts";
import { heapPlace } from "./items.ts";
import { storeValue } from "./managed.ts";
import { checkOperandOrder } from "./order.ts";
import { isUndefined } from "./presence.ts";
import { formatInto, lowerParts } from "./text.ts";
import { bytesOf, dataOf, filledBytes } from "./transfers.ts";
import { INVALID, stringLiteral, temporary, use } from "./values.ts";

function resultType({ fields }: StructType): CType {
  return fields.find(({ name }) => name === "result")?.type ?? VOID;
}

/* ---- Arrays ---- */

/** An array on the heap moves when another handler adds to it, which the HAL would not notice. */
function canMove(view: ArrayView): boolean {
  return view.storage === "param" && view.isHeap;
}

function receivingData({ codegen }: FunctionScope, call: Node, view: ArrayView): string {
  return canMove(view)
    ? `panio_heap_alloc(${lengthOf(view)}, ${heapPlace(codegen, call)})`
    : dataOf(view);
}

/** Runs when `op` is done, which has `data` and `len` for what it has received. */
function finishReceiving(scope: FunctionScope, view: ArrayView, op: string): void {
  const { codegen, lines } = scope;
  const isFilled = `${op}.result.ok && ${op}.len != 0`;
  const mark = markChange(scope, view);
  if (canMove(view)) {
    const args = [dataOf(view), lengthOf(view), `${op}.data`, `${op}.result.ok ? ${op}.len : 0`];
    lines.push(`${use(codegen, "panio_bytes_take")}(${args.join(", ")});`);
  }
  if (mark !== "") {
    lines.push(`if (${isFilled}) ${mark};`);
  }
}

/* ---- Cameras ---- */

/** A call that is done when it returns; `run` gets the place for the reason of a failure. */
function checkedCall(scope: FunctionScope, run: (error: string) => string): Expr {
  const type = resultOf(scope.codegen.analysis.project.structs, VOID);
  const result = temporary(scope, "done", type);
  scope.lines.push(`${result}.ok = ${run(`&${result}.error`)};`);
  return { code: result, type };
}

/** The methods of a camera that give a `Result` without waiting. */
export function cameraCall(
  scope: FunctionScope,
  call: CallExpression,
  { cName }: CameraDevice,
  name: string,
): Expr | undefined {
  const { codegen } = scope;
  if (name === "init") {
    return checkedCall(
      scope,
      (error) => `${use(codegen, "panio_camera_init")}(&${cName}, ${error})`,
    );
  }
  if (name !== "setControl") {
    return undefined;
  }
  const [control = call, value = call] = call.arguments;
  checkOperandOrder(scope, call, [...call.arguments]);
  const args = [lowerAs(scope, control, SYMBOL), lowerAs(scope, value, I32)].join(", ");
  return checkedCall(
    scope,
    (error) => `${use(codegen, "panio_camera_set_control")}(${args}, ${error})`,
  );
}

export function awaitCapture(scope: FunctionScope, call: CallExpression): Expr {
  const { codegen, lines } = scope;
  const picture = filledBytes(scope, call.arguments[0] ?? call);
  if (picture === undefined) {
    return INVALID;
  }
  const type = cameraOp(codegen.analysis.project.structs);
  const op = childFrame(scope, "camera", type);
  const data = `.data = ${receivingData(scope, call, picture)}`;
  lines.push(`${op} = (${type.name}){${data}, .cap = ${lengthOf(picture)}};`);
  const poll = `${use(codegen, "panio_camera_capture")}(&${op}, ctx)`;
  awaitWhile(scope, call, `${poll} == PANIO_POLL_PENDING`);
  finishReceiving(scope, picture, op);
  return { code: `${op}.result`, type: resultType(type) };
}

/* ---- Cards ---- */

interface CardMethod {
  readonly fn: string;
  readonly op: (structs: StructRegistry, text: ScalarType) => StructType;
}

const CARD_METHODS: Readonly<Record<string, CardMethod>> = {
  mount: { fn: "panio_sd_mount", op: sdOp },
  remove: { fn: "panio_sd_remove", op: sdOp },
  mkdir: { fn: "panio_sd_mkdir", op: sdOp },
  stat: { fn: "panio_sd_stat", op: sdStatOp },
  read: { fn: "panio_sd_read", op: sdReadOp },
  readText: { fn: "panio_sd_read_text", op: sdTextOp },
  write: { fn: "panio_sd_write", op: sdWriteOp },
  append: { fn: "panio_sd_write", op: sdWriteOp },
};

/** One operation of a card, and the frame with its state and the texts that are formatted for it. */
interface CardCall {
  readonly scope: FunctionScope;
  readonly call: CallExpression;
  readonly method: string;
  readonly frame: string;
}

/** The fields of an operation, and what runs when it is done. */
interface CardFields {
  readonly fields: readonly string[];
  /** The error of a call whose data does not fit; `cut` is a C condition. */
  readonly cut?: string;
  readonly finish?: () => void;
}

/** Formats a text into the frame of an operation, and returns the flag for one that does not fit. */
function formatText(
  scope: FunctionScope,
  node: Node,
  { chars, length }: Pick<TextTarget, "chars" | "length">,
): string {
  const parts = lowerParts(scope, node);
  const overflow = temporary(scope, "cut", BOOL);
  scope.lines.push(`${overflow} = false;`);
  const target = { chars, capacity: `sizeof ${chars}`, overflow };
  formatInto(scope, parts, length === undefined ? target : { ...target, length });
  return overflow;
}

/** Without a heap, a text that is built for a file has a limited length. */
function isFormatted({ codegen: { analysis } }: FunctionScope, data: Node | undefined): boolean {
  return data !== undefined && isFileText(analysis, unwrap(data)) && analysis.heap === undefined;
}

/** The path in C, unless it has to be formatted; `mount` has none. */
function constantPath({ codegen }: FunctionScope, path: Node | undefined): string | undefined {
  if (path === undefined) {
    return "NULL";
  }
  const constant = evaluate(codegen.analysis, path);
  return typeof constant === "string" ? stringLiteral(constant) : undefined;
}

function cardFrame(scope: FunctionScope, call: CallExpression, op: StructType): string {
  const [path, data] = call.arguments;
  const buffers = {
    ...(constantPath(scope, path) === undefined && { path: bytes(SD_PATH_BYTES, CHAR) }),
    ...(isFormatted(scope, data) && { text: bytes(SD_TEXT_BYTES, CHAR) }),
  };
  const stem = op.name.replace(/^panio_(?<stem>\w+)_op_t$/u, "$<stem>");
  const name = [stem, ...Object.keys(buffers), "frame"].join("_");
  return childFrame(scope, name, struct(name, { op, ...buffers }));
}

/* Data */

/** The length of a string on the heap is the one of JavaScript, not the number of bytes. */
function textBytes(scope: FunctionScope, data: Node): readonly [chars: string, length: string] {
  const { analysis } = scope.codegen;
  const constant = evaluate(analysis, data);
  if (typeof constant === "string") {
    return [stringLiteral(constant), String(new TextEncoder().encode(constant).length)];
  }
  const { text: type } = analysis.project.facts;
  const value = lowerAs(scope, data, type);
  const text = storeValue(scope, "data", { node: data, type, value });
  if (isSlice(type)) {
    return [`${text}.ptr`, `${text}.len`];
  }
  const chars = isManaged(type) ? `${text}.chars` : text;
  return [chars, `strlen(${chars})`];
}

function sentText({ scope, frame }: CardCall, data: Node): CardFields {
  if (isFormatted(scope, data)) {
    const chars = `${frame}.text`;
    const length = temporary(scope, "size", U16);
    const cut = formatText(scope, data, { chars, length });
    return { fields: [`.data = (const uint8_t *)${chars}`, `.len = ${length}`], cut };
  }
  const [chars, length] = textBytes(scope, data);
  return { fields: [`.data = (const uint8_t *)${chars}`, `.len = ${length}`] };
}

function sentArray({ scope, call, frame }: CardCall, data: Node): CardFields | undefined {
  const { codegen, lines } = scope;
  const view = bytesOf(scope, data);
  if (view === undefined) {
    return undefined;
  }
  const length = `.len = ${lengthOf(view)}`;
  if (!canMove(view)) {
    return { fields: [`.data = ${dataOf(view)}`, length] };
  }
  const args = [dataOf(view), lengthOf(view), heapPlace(codegen, call)];
  const copy = `${use(codegen, "panio_bytes_copy")}(${args.join(", ")})`;
  const finish = (): void => {
    lines.push(`panio_heap_free((void *)${frame}.op.data);`);
  };
  return { fields: [`.data = ${copy}`, length], finish };
}

/** Only names, fields and calls have facts; other texts are literals or built right here. */
function isArray({ codegen: { analysis } }: FunctionScope, data: Node): boolean {
  const fact = analysis.project.facts.ofNode.get(unwrap(data));
  const source = arraySource(resolveRef(analysis, data));
  return source !== undefined || (fact !== undefined && !isText(fact));
}

function writeFields(card: CardCall, data: Node): CardFields | undefined {
  const sent = isArray(card.scope, data) ? sentArray(card, data) : sentText(card, data);
  const mode = `.append = ${String(card.method === "append")}`;
  return sent && { ...sent, fields: [...sent.fields, mode] };
}

function readFields(card: CardCall, into: Node, offset: Node | undefined): CardFields | undefined {
  const { scope, call, frame } = card;
  const view = filledBytes(scope, into);
  if (view === undefined) {
    return undefined;
  }
  const isAtStart = offset === undefined || isUndefined(scope, offset);
  const start = isAtStart ? "0" : saturate(scope, lowerExpression(scope, offset), "u32");
  const data = `.data = ${receivingData(scope, call, view)}`;
  return {
    fields: [data, `.cap = ${lengthOf(view)}`, `.offset = ${start}`],
    finish: () => finishReceiving(scope, view, `${frame}.op`),
  };
}

/** Without a heap, the text is only borrowed until a task reads the next one from the card. */
function fileText({ codegen }: FunctionScope, call: Node, chars: string): string {
  const { text } = codegen.analysis.project.facts;
  if (isManaged(text)) {
    return `${use(codegen, "panio_string_copy")}(${chars}, ${heapPlace(codegen, call)})`;
  }
  return isSlice(text) ? `${use(codegen, "panio_slice_of")}(${chars})` : chars;
}

function textFields(card: CardCall, { cName }: SdCardDevice): CardFields | undefined {
  const { scope, call, frame } = card;
  const limit = textLimit(scope.codegen.analysis, call);
  if (limit === undefined) {
    const message = `\`maxBytes\` must be a constant integer in 0..${MAX_TEXT_BYTES}, for which the program reserves memory`;
    scope.codegen.analysis.reporter.error(call.arguments[1] ?? call, "NOT_CONSTANT", message);
    return undefined;
  }
  const result = `${frame}.op.result`;
  const finish = (): void => {
    const text = fileText(scope, call, `${cName}.text`);
    scope.lines.push(`if (${result}.ok) ${result}.value = ${text};`);
  };
  return { fields: [`.cap = ${limit}`], finish };
}

function cardFields(card: CardCall, device: SdCardDevice): CardFields | undefined {
  const { call, method } = card;
  const [, data = call, offset] = call.arguments;
  switch (method) {
    case "read": {
      return readFields(card, data, offset);
    }
    case "readText": {
      return textFields(card, device);
    }
    case "write":
    case "append": {
      return writeFields(card, data);
    }
    default: {
      return { fields: [] };
    }
  }
}

/* Paths */

/** The path and the error of an operation that is not to start, because a text does not fit. */
function callState({ scope, call, frame }: CardCall, dataCut: string | undefined): string {
  const [path = call] = call.arguments;
  const constant = constantPath(scope, call.arguments[0]);
  const overflow = dataCut === undefined ? "" : `${dataCut} ? PANIO_SD_BUFFER_OVERFLOW : `;
  if (constant !== undefined) {
    return `{.path = ${constant}, .err = ${overflow}PANIO_SD_OK_ERR}`;
  }
  const cut = formatText(scope, path, { chars: `${frame}.path` });
  const error = `${overflow}${cut} ? PANIO_SD_INVALID : PANIO_SD_OK_ERR`;
  return `{.path = ${frame}.path, .err = ${error}}`;
}

interface CardPoll {
  readonly fn: string;
  readonly type: StructType;
}

/** The path comes last: an `await` in the data would use the memory of the frame, too. */
function runCard(card: CardCall, device: SdCardDevice, { fn, type }: CardPoll): Expr {
  const { scope, call, frame } = card;
  const state = cardFields(card, device);
  if (state === undefined) {
    return INVALID;
  }
  const start = [`.call = ${callState(card, state.cut)}`, ...state.fields].join(", ");
  scope.lines.push(`${frame}.op = (${type.name}){${start}};`);
  const poll = `${use(scope.codegen, fn)}(&${device.cName}, &${frame}.op, ctx)`;
  awaitWhile(scope, call, `${poll} == PANIO_POLL_PENDING`);
  state.finish?.();
  return calledValue(scope, { code: `${frame}.op.result`, type: resultType(type) });
}

export function awaitCard(
  scope: FunctionScope,
  call: CallExpression,
  device: SdCardDevice,
  method: string,
): Expr | undefined {
  const { facts, structs } = scope.codegen.analysis.project;
  const spec = CARD_METHODS[method];
  if (spec === undefined) {
    return undefined;
  }
  checkOperandOrder(scope, call, [...call.arguments]);
  const type = spec.op(structs, facts.text);
  const frame = cardFrame(scope, call, type);
  return runCard({ scope, call, method, frame }, device, { fn: spec.fn, type });
}
