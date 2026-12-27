import {
  type CallExpression,
  type Node,
  type ObjectLiteralExpression,
  isArrowFunction,
  isAwaitExpression,
  isReturnStatement,
} from "typescript/ast";

import { bodyDescendants, isInlineCallback } from "../analysis/callbacks.ts";
import { entryOf, propertyKey, resolveRef } from "../analysis/refs.ts";
import { isPlainRecord, liveBody, returnsResponse, writerMethod } from "../analysis/streams.ts";
import { calledFunctions } from "../analysis/usage.ts";
import { isBranch, outermost, unwrap } from "../ast.ts";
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
import { fieldOf } from "./unions.ts";
import { fail, use } from "./values.ts";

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
    runCallback(scope, { callback, node, args: [], result: { kind: "none" } });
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

/** Whether the function around `node` returns its value. */
function isReturned(node: Node): boolean {
  let value = outermost(node);
  while (isAwaitExpression(value.parent) || isBranch(value)) {
    value = outermost(value.parent);
  }
  const { parent } = value;
  return isReturnStatement(parent) || (isArrowFunction(parent) && parent.body === value);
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
  const isLive =
    suspends && returnsResponse(analysis.project, node) && canAnswerLive(analysis, node);
  if (isLive && !isReturned(call)) {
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

/** The fields of an event and their names on the wire, in the order in which they are sent. */
const EVENT_FIELDS: ReadonlyMap<string, string> = new Map([
  ["event", "event"],
  ["id", "id"],
  ["retryMs", "retry"],
  ["data", "data"],
]);

function literalValues(scope: FunctionScope, node: ObjectLiteralExpression): EventValues {
  const entries = node.properties
    .flatMap((property) => entryOf(property) ?? [])
    .map(({ name, value }) => [propertyKey(name) ?? "", value] as const);
  const names = new Set(entries.map(([name]) => name));
  const sent = [...EVENT_FIELDS.keys()].filter((name) => names.has(name));
  if (sent.join(",") !== [...names].join(",")) {
    checkOperandOrder(
      scope,
      node,
      entries.map(([, value]) => value),
    );
  }
  return new Map(entries.map(([name, value]) => [name, { parts: textParts(scope, value) }]));
}

function heldValue(scope: FunctionScope, node: Node, { code, type }: Expr): EventValue {
  return isOptional(type)
    ? {
        isPresent: `${code}.some`,
        parts: [valuePart(scope, node, { code: `${code}.value`, type: optionalPlace(type) })],
      }
    : { parts: [valuePart(scope, node, { code, type })] };
}

/** `SseEvent`, which types an object literal that spreads another event. */
function eventType({ facts: { text }, structs }: Project): StructType {
  return internStruct(structs, "record", "SseEvent", [
    { name: "data", type: text },
    { name: "event", type: optionalOf(structs, text) },
    { name: "id", type: optionalOf(structs, text) },
    { name: "retryMs", type: optionalOf(structs, U32) },
  ]);
}

function structValues(scope: FunctionScope, node: Node): EventValues {
  const { project } = scope.codegen.analysis;
  const fact = project.facts.ofNode.get(unwrap(node));
  const type = (fact && sizedType(fact)) ?? eventType(project);
  const value = lowerAs(scope, node, type);
  const event = { code: storeValue(scope, "event", { node, type, value }), type };
  return new Map(
    [...EVENT_FIELDS.keys()].flatMap((name) => {
      const field = fieldOf(scope, event, name, node);
      return field === undefined ? [] : [[name, heldValue(scope, node, field)] as const];
    }),
  );
}

function eventLines(scope: FunctionScope, node: Node, op: string): readonly string[] {
  const { codegen } = scope;
  const event = unwrap(node);
  const values = isPlainRecord(event) ? literalValues(scope, event) : structValues(scope, node);
  return [...EVENT_FIELDS].flatMap(([name, label]) => {
    const { isPresent, parts } = values.get(name) ?? {};
    if (parts === undefined) {
      return [];
    }
    const end =
      name === "data"
        ? `${use(codegen, "panio_http_sse_data")}(&text, start);`
        : `${use(codegen, "panio_http_sse_field")}(&${op}, &text, start);`;
    const lines = labeledText(codegen, `${label}: `, parts, end);
    return isPresent === undefined ? lines : [`if (${isPresent}) {`, ...lines, "}"];
  });
}

/* ---- Writers ---- */

/** `out.write(text)` and `events.send(event)`, which format right into the buffer that is sent. */
export function awaitWrite(scope: FunctionScope, call: CallExpression): Expr {
  const { codegen } = scope;
  const { project } = codegen.analysis;
  const { structs } = project;
  const [value = call] = call.arguments;
  checkConnection(scope, call, "writer");
  const type = httpWriteOp(structs);
  const op = childFrame(scope, "http_write", type);
  const isEvent = writerMethod(project, call) === "send";
  const lines = isEvent
    ? eventLines(scope, value, op)
    : formatText(codegen, lowerParts(scope, value));
  scope.lines.push(
    "{",
    "panio_text_t text;",
    `${op} = (${type.name}){0};`,
    `${use(codegen, "panio_text_begin")}(&text, conn->tx_buf, ${bodyCapacity(scope)});`,
    ...lines,
    `${use(codegen, "panio_http_write_begin")}(conn, &${op}, &text);`,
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
