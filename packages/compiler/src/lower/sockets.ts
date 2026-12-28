import type { CallExpression, Node } from "typescript/ast";

import { socketMethod } from "../analysis/sockets.ts";
import { unwrap } from "../ast.ts";
import { BOOL, DURATION, U8, VOID, isMaybe, optionalOf, resultOf } from "../ctypes.ts";
import { httpWsReceiveOp, httpWsSendOp } from "../drivers/structs.ts";
import type { Expr, FunctionScope } from "../types.ts";
import { awaitWhile, childFrame } from "./await.ts";
import { calledValue } from "./calls.ts";
import { checkWait } from "./durations.ts";
import { arrayView, lengthOf, readElement } from "./elements.ts";
import { lowerAs } from "./expressions.ts";
import { bodyCapacity, checkConnection } from "./http.ts";
import { evaluatedOnce } from "./optionals.ts";
import { isUndefined } from "./presence.ts";
import { formatText, lowerParts } from "./text.ts";
import { INVALID, coerce, fail, use } from "./values.ts";

/* ---- Sending ---- */

/** A message that is formatted right into the buffer which is sent. */
interface Outgoing {
  readonly lines: readonly string[];
  readonly kind: "PANIO_WS_BINARY" | "PANIO_WS_TEXT";
  readonly size: string;
  /** C condition for a message that does not fit. */
  readonly isCut: string;
}

function outgoingText(scope: FunctionScope, value: Node): Outgoing {
  const { codegen } = scope;
  const parts = lowerParts(scope, value);
  const begin = use(codegen, "panio_text_begin");
  return {
    lines: [
      "panio_text_t text;",
      `${begin}(&text, conn->tx_buf, ${bodyCapacity(scope)});`,
      ...formatText(codegen, parts),
    ],
    kind: "PANIO_WS_TEXT",
    size: "text.len",
    isCut: "text.cut",
  };
}

function outgoingBytes(scope: FunctionScope, value: Node): Outgoing | undefined {
  scope.expected.set(unwrap(value), U8);
  const view = arrayView(scope, value);
  if (view === undefined) {
    return undefined;
  }
  const byte = coerce(scope, value, readElement(scope, view, "i"), U8);
  return {
    lines: [
      `const uint16_t size = ${lengthOf(view)};`,
      `const bool cut = size >= ${bodyCapacity(scope)};`,
      `for (uint16_t i = 0; !cut && i < size; i++) conn->tx_buf[i] = (char)${byte};`,
    ],
    kind: "PANIO_WS_BINARY",
    size: "size",
    isCut: "cut",
  };
}

/** The operation shares its memory with what the message waited for, and so gets it afterwards. */
function awaitSent(
  scope: FunctionScope,
  call: CallExpression,
  { lines, kind, size, isCut }: Outgoing,
): Expr {
  const { codegen } = scope;
  const { structs } = codegen.analysis.project;
  const type = httpWsSendOp(structs);
  const op = childFrame(scope, "http_ws_send", type);
  const poll = `${use(codegen, "panio_http_ws_send")}(conn, &${op}, ctx)`;
  const fields = `.size = ${size}, .kind = ${kind}, .step = PANIO_HTTP_WS_READ, .is_cut = ${isCut}`;
  scope.lines.push("{", ...lines, `${op} = (${type.name}){${fields}};`, "}");
  awaitWhile(scope, call, `${poll} == PANIO_POLL_PENDING`);
  return { code: `${op}.write.result`, type: resultOf(structs, VOID) };
}

function awaitSend(scope: FunctionScope, call: CallExpression, isText: boolean): Expr {
  const [value = call] = call.arguments;
  const outgoing = isText ? outgoingText(scope, value) : outgoingBytes(scope, value);
  return outgoing === undefined ? INVALID : awaitSent(scope, call, outgoing);
}

/* ---- Receiving ---- */

/** A timeout that is missing when the program runs counts as none, too. */
export function lowerTimeout(
  scope: FunctionScope,
  node: Node | undefined,
  none: "PANIO_TCP_NO_TIMEOUT" | "PANIO_UDP_NO_TIMEOUT",
): string {
  if (node === undefined || isUndefined(scope, node)) {
    return none;
  }
  const { facts, structs } = scope.codegen.analysis.project;
  if (!isMaybe(facts.ofNode.get(unwrap(node)))) {
    return lowerAs(scope, node, DURATION);
  }
  const type = optionalOf(structs, DURATION);
  const timeout = evaluatedOnce(scope, { code: lowerAs(scope, node, type), type });
  return `(${timeout.isPresent} ? ${timeout.value.code} : ${none})`;
}

/** A WebSocket always waits for its message, unlike a UDP socket. */
function messageTimeout(scope: FunctionScope, node: Node | undefined): string {
  if (node !== undefined) {
    checkWait(scope.codegen.analysis, node);
  }
  return lowerTimeout(scope, node, "PANIO_TCP_NO_TIMEOUT");
}

/** Without a heap, the message is only borrowed: the next call of `receive` overwrites it. */
function awaitReceive(scope: FunctionScope, call: CallExpression): Expr {
  const { codegen } = scope;
  const { heap, project } = codegen.analysis;
  const ms = messageTimeout(scope, call.arguments[0]);
  const frame = httpWsReceiveOp(project.structs, project.facts.text);
  const op = childFrame(scope, "http_ws_receive", frame);
  scope.lines.push(`${use(codegen, "panio_http_ws_receive_begin")}(conn, &${op}, ${ms});`);
  const poll = `${use(codegen, "panio_http_ws_receive")}(conn, &${op}, ctx)`;
  awaitWhile(scope, call, `${poll} == PANIO_POLL_PENDING`);
  const take = heap === undefined ? "panio_http_ws_borrow" : "panio_http_ws_copy";
  scope.lines.push(`${use(codegen, take)}(conn, &${op});`);
  const type = frame.fields.find(({ name }) => name === "result")?.type ?? VOID;
  return calledValue(scope, { code: `${op}.result`, type });
}

/* ---- Methods ---- */

function awaitClose(scope: FunctionScope, call: CallExpression): Expr {
  const { codegen } = scope;
  scope.lines.push(`${use(codegen, "panio_http_ws_end")}(conn);`);
  awaitWhile(scope, call, `${use(codegen, "panio_http_ws_leaves")}(conn, ctx)`);
  return { code: "", type: VOID };
}

/** A method of a WebSocket that the task has to wait for. */
export function awaitSocket(scope: FunctionScope, call: CallExpression): Expr {
  checkConnection(scope, call, "socket");
  switch (socketMethod(scope.codegen.analysis.project, call)) {
    case "send": {
      return awaitSend(scope, call, true);
    }
    case "sendBytes": {
      return awaitSend(scope, call, false);
    }
    case "receive": {
      return awaitReceive(scope, call);
    }
    case "close": {
      return awaitClose(scope, call);
    }
    default: {
      return fail(scope, call, `\`${call.expression.getText()}\` cannot be awaited on the device`);
    }
  }
}

/** `socket.isOpen()` */
export function socketCall(scope: FunctionScope, node: CallExpression): Expr | undefined {
  const { codegen } = scope;
  if (socketMethod(codegen.analysis.project, node) !== "isOpen") {
    return undefined;
  }
  checkConnection(scope, node, "socket");
  return { code: `${use(codegen, "panio_http_is_open")}(conn)`, type: BOOL };
}
