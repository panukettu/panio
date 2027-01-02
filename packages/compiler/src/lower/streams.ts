import {
  type CallExpression,
  type Node,
  type ObjectLiteralExpression,
  isArrowFunction,
  isAwaitExpression,
  isReturnStatement,
} from "tsrs/ast";

import { bodyDescendants, isInlineCallback } from "../analysis/callbacks.ts";
import { entryOf, propertyKey, resolveRef } from "../analysis/refs.ts";
import { isPlainRecord, liveBody, returnsResponse, writerMethod } from "../analysis/streams.ts";
import { calledFunctions } from "../analysis/usage.ts";
import { enclosingFunction, isBranch, outermost, unwrap } from "../ast.ts";
import {
  BOOL,
  U32,
  VOID,
  internStruct,
  isOptional,
  optionalOf,
  optionalPlace,
  resultOf,
  sizedType,
} from "../ctypes.ts";
import { httpWriteOp } from "../drivers/structs.ts";
import type {
  Analysis,
  Codegen,
  Expr,
  FunctionNode,
  FunctionScope,
  FunctionUnit,
  LiveBody,
  Project,
  StructType,
  TextPart,
} from "../types.ts";
import { awaitUnit, awaitWhile, childFrame } from "./await.ts";
import { runCallback } from "./callbacks.ts";
import { lowerAs } from "./expressions.ts";
import { unitOf } from "./functions.ts";
import { bodyCapacity, checkConnection, connectionArgument } from "./http.ts";
import { storeValue } from "./managed.ts";
import { checkOperandOrder } from "./order.ts";
import { formatText, labeledText, lowerParts, textParts, valuePart } from "./text.ts";
import { heldRecords } from "./unions.ts";
import { capture, coerce, fail, ungroup, use } from "./values.ts";

/* ---- Responses ---- */

/** The function that sends the response, which gets nothing but the writer. */
function writeFunction(
  scope: FunctionScope,
  node: Node,
  { write }: LiveBody,
): FunctionNode | undefined {
  const callback = write && resolveRef(scope.codegen.analysis, write);
  if (callback?.kind !== "function") {
    const message = "write the function that sends this response right here, or name it";
    fail(scope, write ?? node, message);
    return undefined;
  }
  const [, extra] = callback.node.parameters;
  if (extra !== undefined) {
    fail(scope, extra, "the function that sends a response only gets its writer");
    return undefined;
  }
  return callback.node;
}

function runWriter(scope: FunctionScope, node: Node, callback: FunctionNode): void {
  const { codegen } = scope;
  if (isInlineCallback(codegen.analysis.project, callback)) {
    runCallback(scope, { callback, node, args: [], result: { kind: "awaited" } });
    return;
  }
  const unit = unitOf(codegen, callback);
  awaitUnit(scope, node, { unit, args: connectionArgument(scope, node, unit) });
}

/** Runs the function of a response after sending the head, which the connection has already. */
export function lowerLive(scope: FunctionScope, node: Node, body: LiveBody): void {
  const { codegen } = scope;
  const callback = writeFunction(scope, node, body);
  if (callback === undefined) {
    return;
  }
  const server = codegen.model.http.server?.cName ?? "";
  const isSending = `${use(codegen, "panio_http_is_sending")}(conn, ctx)`;
  scope.lines.push(`if (${use(codegen, "panio_http_stream_begin")}(&${server}, conn)) {`);
  awaitWhile(scope, node, isSending);
  runWriter(scope, node, callback);
  scope.lines.push(`${use(codegen, "panio_http_stream_end")}(conn);`);
  awaitWhile(scope, node, isSending);
  scope.lines.push("}");
}

/** Whether the function around `node` answers with its value, which no inline callback does. */
function isAnswer(project: Project, node: Node): boolean {
  let value = outermost(node);
  while (isAwaitExpression(value.parent) || isBranch(value)) {
    value = outermost(value.parent);
  }
  const { parent } = value;
  const isReturned =
    isReturnStatement(parent) || (isArrowFunction(parent) && parent.body === value);
  const home = enclosingFunction(value);
  const canAnswer =
    home !== undefined && !isInlineCallback(project, home) && returnsResponse(project, home);
  return isReturned && canAnswer;
}

function canAnswerLive(analysis: Analysis, node: FunctionNode): boolean {
  const { project } = analysis;
  return [...calledFunctions(analysis, node)].some((called) =>
    bodyDescendants(project, called).some((child) => liveBody(project, child) !== undefined),
  );
}

/** The device sends a response as soon as it is created, so nothing can drop one. */
export function checkDropped(
  scope: FunctionScope,
  call: Node,
  { node, suspends }: FunctionUnit,
): void {
  const { analysis } = scope.codegen;
  const { project } = analysis;
  const isLive = suspends && returnsResponse(project, node) && canAnswerLive(analysis, node);
  if (isLive && !isAnswer(project, call)) {
    fail(scope, call, "return this response right here; a stream begins where it is created");
  }
}

/* ---- Events ---- */

interface EventValue {
  /** C condition for a field that can be missing. */
  readonly isPresent?: string;
  readonly parts: readonly TextPart[];
}

type EventValues = ReadonlyMap<string, EventValue>;

/** An event that a value can be. */
interface HeldEvent {
  /** C condition for being that one, if there are others. */
  readonly test?: string;
  readonly values: EventValues;
}

const RETRY = "retryMs";

/** The fields of an event and their names on the wire, in the order in which they are sent. */
const EVENT_FIELDS: ReadonlyMap<string, string> = new Map([
  ["event", "event"],
  ["id", "id"],
  [RETRY, "retry"],
  ["data", "data"],
]);

function linesIf(test: string | undefined, lines: readonly string[]): readonly string[] {
  return test === undefined ? lines : [`if (${test}) {`, ...lines, "}"];
}

function literalParts(scope: FunctionScope, name: string, value: Node): readonly TextPart[] {
  if (name !== RETRY) {
    return textParts(scope, value);
  }
  const { setup, value: part } = capture(scope, () =>
    valuePart(scope, value, { code: lowerAs(scope, value, U32), type: U32 }),
  );
  return [{ ...part, setup }];
}

function literalValues(scope: FunctionScope, node: ObjectLiteralExpression): EventValues {
  const entries = node.properties
    .flatMap((property) => entryOf(property) ?? [])
    .map(({ name, value }) => [propertyKey(name, scope.codegen.analysis) ?? "", value] as const);
  const names = new Set(entries.map(([name]) => name));
  const sent = [...EVENT_FIELDS.keys()].filter((name) => names.has(name));
  if (sent.join(",") !== [...names].join(",")) {
    checkOperandOrder(
      scope,
      node,
      entries.map(([, value]) => value),
    );
  }
  return new Map(
    entries.map(([name, value]) => [name, { parts: literalParts(scope, name, value) }]),
  );
}

function heldValue(
  scope: FunctionScope,
  node: Node,
  name: string,
  { code, type }: Expr,
): EventValue {
  if (isOptional(type)) {
    const held = { code: `${code}.value`, type: optionalPlace(type) };
    return { ...heldValue(scope, node, name, held), isPresent: `${code}.some` };
  }
  const value =
    name === RETRY ? { code: coerce(scope, node, { code, type }, U32), type: U32 } : { code, type };
  return { parts: [valuePart(scope, node, value)] };
}

/** `SseEvent`, which types an object literal that spreads another event. */
function eventType({ facts: { text }, structs }: Project): StructType {
  return internStruct(structs, "record", "SseEvent", [
    { name: "data", type: text },
    { name: "event", type: optionalOf(structs, text) },
    { name: "id", type: optionalOf(structs, text) },
    { name: RETRY, type: optionalOf(structs, U32) },
  ]);
}

function heldEvents(scope: FunctionScope, node: Node): readonly HeldEvent[] {
  const { codegen } = scope;
  const { project } = codegen.analysis;
  const fact = project.facts.ofNode.get(unwrap(node));
  const known = fact && sizedType(fact);
  const type = known?.kind === "struct" ? known : eventType(project);
  const value = lowerAs(scope, node, type);
  const place = storeValue(scope, "event", { node, type, value });
  return heldRecords(codegen, type, place).map(({ fields, ...held }) => {
    const values = [...fields]
      .filter(([name]) => EVENT_FIELDS.has(name))
      .map(([name, field]) => [name, heldValue(scope, node, name, field)] as const);
    return { ...held, values: new Map(values) };
  });
}

function fieldLines(codegen: Codegen, values: EventValues): readonly string[] {
  return [...EVENT_FIELDS].flatMap(([name, label]) => {
    const { isPresent, parts } = values.get(name) ?? {};
    if (parts === undefined) {
      return [];
    }
    const end =
      name === "data"
        ? `${use(codegen, "panio_http_sse_data")}(&text, start);`
        : `${use(codegen, "panio_http_sse_field")}(&op, &text, start);`;
    const lines = labeledText(codegen, `${label}: `, parts, end);
    return linesIf(isPresent, lines);
  });
}

function eventLines(scope: FunctionScope, node: Node): readonly string[] {
  const event = unwrap(node);
  const events = isPlainRecord(scope.codegen.analysis, event)
    ? [{ values: literalValues(scope, event) }]
    : heldEvents(scope, node);
  return events.flatMap(({ test, values }: HeldEvent) =>
    linesIf(test && ungroup(test), fieldLines(scope.codegen, values)),
  );
}

/* ---- Writers ---- */

/**
 * `out.write(text)` and `events.send(event)`, which format right into the buffer that is sent. The
 * operation shares its memory with what the text waited for, and so only gets it after the text.
 */
export function awaitWrite(scope: FunctionScope, call: CallExpression): Expr {
  const { codegen } = scope;
  const { project } = codegen.analysis;
  const { structs } = project;
  const [value = call] = call.arguments;
  checkConnection(scope, call, "writer");
  const type = httpWriteOp(structs);
  const op = childFrame(scope, "http_write", type);
  const isEvent = writerMethod(project, call) === "send";
  const lines = isEvent ? eventLines(scope, value) : formatText(codegen, lowerParts(scope, value));
  scope.lines.push(
    "{",
    "panio_text_t text;",
    `${type.name} op = {0};`,
    `${use(codegen, "panio_text_begin")}(&text, conn->tx_buf, ${bodyCapacity(scope)});`,
    ...lines,
    `${use(codegen, "panio_http_write_begin")}(conn, &op, &text);`,
    `${op} = op;`,
    "}",
  );
  awaitWhile(
    scope,
    call,
    `${use(codegen, "panio_http_write")}(conn, &${op}, ctx) == PANIO_POLL_PENDING`,
  );
  return { code: `${op}.result`, type: resultOf(structs, VOID) };
}

/** `out.isOpen()` */
export function writerCall(scope: FunctionScope, node: CallExpression): Expr | undefined {
  const { codegen } = scope;
  if (writerMethod(codegen.analysis.project, node) !== "isOpen") {
    return undefined;
  }
  checkConnection(scope, node, "writer");
  return { code: `${use(codegen, "panio_http_is_open")}(conn)`, type: BOOL };
}
