import {
  type CallExpression,
  type ConditionalExpression,
  type NewExpression,
  type Node,
  type ParameterDeclaration,
  isAwaitExpression,
  isCallExpression,
  isConditionalExpression,
  isIdentifier,
  isNewExpression,
  isPropertyAccessExpression,
} from "tsrs/ast";

import { evaluate } from "../analysis/constants.ts";
import { namedOption, optionName } from "../analysis/radios.ts";
import { entryOf, isResponse, resolveRef } from "../analysis/refs.ts";
import { isRouteInput, isSocket } from "../analysis/sockets.ts";
import { isInvocation, isWriter, liveBody, returnsResponse } from "../analysis/streams.ts";
import { isFunctionNode, unwrap } from "../ast.ts";
import { SLICE, SYMBOL, U16, U8, VOID, fieldFor, internStruct } from "../ctypes.ts";
import { HTTP_METHODS } from "../drivers/structs.ts";
import { httpType } from "../facts.ts";
import type {
  Analysis,
  CType,
  Codegen,
  Expr,
  Field,
  FunctionNode,
  FunctionScope,
  FunctionUnit,
  LiveBody,
  OptionalExpr,
  RouteHandler,
  TextPart,
} from "../types.ts";
import { awaitCall, lowerAwait } from "./await.ts";
import { lowerCall } from "./calls.ts";
import { hasSpread, isMissing, isWrittenHere, lowerOption } from "./devices.ts";
import { lowerAs, lowerCondition } from "./expressions.ts";
import { unitOf } from "./functions.ts";
import { decodeJson } from "./json-decode.ts";
import { encodeJson } from "./json-encode.ts";
import { isPromiseCall } from "./promises.ts";
import { socketCall } from "./sockets.ts";
import { checkDropped, lowerLive, writerCall } from "./streams.ts";
import {
  flashPart,
  formatText,
  labeledText,
  lowerParts,
  lowerTextInto,
  textParts,
} from "./text.ts";
import { INVALID, fail, stringLiteral, symbolName, temporary, ungroup, use } from "./values.ts";

/* ---- Functions ---- */

function isRequest({ project }: Analysis, node: Node): boolean {
  return httpType(project, node) === "Request";
}

/** Whether the connection stands for a parameter: a request, a WebSocket, or a writer. */
function isConnected(analysis: Analysis, node: Node): boolean {
  const { project } = analysis;
  return isRequest(analysis, node) || isSocket(project, node) || isWriter(project, node);
}

/** What a function gets that reads a request or answers it; a frame keeps the slot instead. */
export function connectionOf(
  analysis: Analysis,
  node: FunctionNode,
  suspends: boolean,
): Pick<FunctionUnit, "connection"> {
  const isUsed =
    returnsResponse(analysis.project, node) ||
    node.parameters.some(({ name }) => isConnected(analysis, name));
  if (!isUsed) {
    return {};
  }
  const connection: Field = suspends
    ? { name: "slot", type: U8 }
    : { name: "conn", type: { kind: "pointer", declaration: "panio_http_conn_t *$" } };
  return { connection };
}

export function connectionArgument(
  scope: FunctionScope,
  call: Node,
  unit: FunctionUnit,
): readonly string[] {
  const { connection, suspends } = unit;
  if (connection === undefined) {
    return [];
  }
  if (scope.unit?.connection === undefined) {
    fail(scope, call, "only code that a route runs can read a request or answer it");
  }
  checkDropped(scope, call, unit);
  return [suspends ? "conn->slot" : "conn"];
}

/** The type of a parameter that the connection stands for, or of the context of a route. */
export function httpParameter(
  analysis: Analysis,
  { name, parent }: ParameterDeclaration,
): CType | undefined {
  const { project } = analysis;
  if (isConnected(analysis, name)) {
    return isIdentifier(name) ? VOID : undefined;
  }
  const first = isFunctionNode(parent) ? parent.parameters[0] : undefined;
  const names = project.facts.routeParams.get(name);
  if (names === undefined || first === undefined || !isRouteInput(project, first.name)) {
    return undefined;
  }
  const fields = names.map((param) => fieldFor(param, SLICE));
  const params = internStruct(project.structs, "record", "RouteParams", fields);
  return fields.length === 0
    ? VOID
    : internStruct(project.structs, "record", "RouteContext", [{ name: "params", type: params }]);
}

export function lowerRoutes(codegen: Codegen): readonly RouteHandler[] {
  const { routes, server } = codegen.model.http;
  const served = server === undefined ? [] : routes;
  return served.flatMap((route) =>
    [...route.handlers].map(([method, handler]) => ({
      route,
      method,
      unit: unitOf(codegen, handler),
    })),
  );
}

/* ---- Requests ---- */

/** Only a function that gets something of a connection, or answers a request, knows it. */
export function checkConnection(
  scope: FunctionScope,
  node: Node,
  name: "request" | "socket" | "writer" = "request",
): void {
  if (scope.unit?.connection === undefined) {
    fail(scope, node, `this function does not get the ${name}; pass it as a parameter`);
  }
}

/** `req.path`, `req.url` and `req.method` */
export function requestProperty(
  scope: FunctionScope,
  owner: Node,
  name: string | undefined,
): Expr | undefined {
  const { codegen } = scope;
  if (!isRequest(codegen.analysis, unwrap(owner))) {
    return undefined;
  }
  checkConnection(scope, owner);
  if (name === "path" || name === "url") {
    return { code: `conn->req.${name}`, type: SLICE };
  }
  const symbols = HTTP_METHODS.map((method) => symbolName(codegen, method));
  return name === "method"
    ? { code: `((const uint8_t[]){${symbols.join(", ")}})[conn->req.method]`, type: SYMBOL }
    : undefined;
}

function requestMethod(analysis: Analysis, node: CallExpression): string | undefined {
  const { expression } = node;
  const isMethod =
    isPropertyAccessExpression(expression) && isRequest(analysis, unwrap(expression.expression));
  return isMethod ? expression.name.text : undefined;
}

/** Whether `node` is `req.header(name)` or `req.query(name)`. */
export function isLookup(analysis: Analysis, node: Node): node is CallExpression {
  const method = isCallExpression(node) ? requestMethod(analysis, node) : undefined;
  return method === "header" || method === "query";
}

export function lookUp(scope: FunctionScope, node: CallExpression): OptionalExpr {
  const { codegen } = scope;
  const { analysis } = codegen;
  const [argument = node] = node.arguments;
  const name = evaluate(analysis, argument);
  if (typeof name !== "string") {
    const message = "the name of a header or a query parameter must be a compile-time constant";
    analysis.reporter.error(argument, "NOT_CONSTANT", message);
    return { value: INVALID };
  }
  checkConnection(scope, node);
  const found = temporary(scope, "found", SLICE);
  const isPresent =
    requestMethod(analysis, node) === "query"
      ? `${use(codegen, "panio_http_query")}(conn, ${stringLiteral(name)}, &${found})`
      : `panio_http_req_header(&conn->req, ${stringLiteral(name)}, &${found}.ptr, &${found}.len)`;
  return { isPresent, value: { code: found, type: SLICE } };
}

/** `req.text()` and `req.json<T>()` */
function requestCall(scope: FunctionScope, node: CallExpression): Expr | undefined {
  const method = requestMethod(scope.codegen.analysis, node);
  if (method !== "text" && method !== "json") {
    return undefined;
  }
  checkConnection(scope, node);
  return method === "text" ? { code: "conn->req.body", type: SLICE } : decodeJson(scope, node);
}

/** A method of a request, a WebSocket or a writer that needs no `await` on the device. */
export function connectionCall(scope: FunctionScope, node: CallExpression): Expr | undefined {
  return requestCall(scope, node) ?? writerCall(scope, node) ?? socketCall(scope, node);
}

/* ---- Responses ---- */

interface Header {
  readonly name: string;
  readonly value: Node;
}

/** A status that is an argument of its own, and the one without it. */
interface StatusArgument {
  readonly node: Node | undefined;
  readonly fallback: string;
}

/** What a call that creates a response says about it. */
interface Reply {
  readonly live?: LiveBody;
  readonly body?: Node | undefined;
  readonly json?: Node | undefined;
  readonly init?: Node | undefined;
  readonly contentType?: string | undefined;
  readonly location?: Node | undefined;
  readonly status?: StatusArgument;
}

const TEXT_TYPE = "text/plain; charset=utf-8";

const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  ["text", TEXT_TYPE],
  ["html", "text/html; charset=utf-8"],
]);

const JSON_TYPE = "application/json";
const EVENT_TYPE = "text/event-stream";
const NO_CACHE = "Cache-Control: no-cache\r\n";

const HEADER_NAME = /^[\w!#$%&'*+.^`|~-]+$/u;

/** What the server says about the connection and the length of the body. */
const SERVER_HEADERS = new Set(["connection", "content-length", "transfer-encoding"]);

function newReply(analysis: Analysis, node: NewExpression): Reply | undefined {
  const [body, init] = node.arguments ?? [];
  return isResponse(resolveRef(analysis, node.expression)) ? { body, init } : undefined;
}

function calledReply(analysis: Analysis, node: CallExpression): Reply | undefined {
  const callee = resolveRef(analysis, node.expression);
  if (callee?.kind !== "member" || !isResponse(callee.owner)) {
    return undefined;
  }
  const [first, second] = node.arguments;
  if (callee.name === "redirect") {
    return { location: first, status: { node: second, fallback: "302" } };
  }
  if (callee.name === "error") {
    return { body: first, contentType: TEXT_TYPE, status: { node: second, fallback: "500" } };
  }
  if (callee.name === "json") {
    return { json: first, init: second, contentType: JSON_TYPE };
  }
  const contentType = CONTENT_TYPES.get(callee.name);
  return contentType === undefined ? undefined : { body: first, init: second, contentType };
}

function liveReply(live: LiveBody, [, init]: readonly Node[]): Reply {
  return { live, init, ...(live.kind === "sse" && { contentType: EVENT_TYPE }) };
}

function replyOf(analysis: Analysis, node: Node): Reply | undefined {
  const live = liveBody(analysis.project, node);
  if (live !== undefined && isInvocation(node)) {
    return liveReply(live, [...(node.arguments ?? [])]);
  }
  if (isNewExpression(node)) {
    return newReply(analysis, node);
  }
  return isCallExpression(node) ? calledReply(analysis, node) : undefined;
}

/** The most bytes of a body, and one more for the NUL that ends a text. */
export function bodyCapacity({ codegen: { model } }: FunctionScope): number {
  return (model.http.server?.txBufferSize ?? 0) + 1;
}

const SEND_BUFFER = "conn->body = (const uint8_t *)conn->tx_buf;";

function lowerReplyText(scope: FunctionScope, body: Node): void {
  const { analysis } = scope.codegen;
  if (resolveRef(analysis, body)?.kind === "record") {
    fail(scope, body, 'write this body as `{ kind: "stream", write }` or `{ kind: "sse", write }`');
    return;
  }
  lowerTextInto(scope, body, {
    chars: "conn->tx_buf",
    capacity: String(bodyCapacity(scope)),
    overflow: "conn->cut",
    length: "conn->body_len",
  });
  scope.lines.push(SEND_BUFFER);
}

function lowerReplyBody(scope: FunctionScope, { body, json }: Reply): void {
  if (body !== undefined) {
    lowerReplyText(scope, body);
  }
  if (json !== undefined) {
    encodeJson(scope, json, bodyCapacity(scope));
    scope.lines.push(SEND_BUFFER);
  }
}

function headerOf(scope: FunctionScope, property: Node, isHere: boolean): readonly Header[] {
  const { analysis } = scope.codegen;
  const entry = entryOf(property);
  const name = entry && optionName(analysis, entry);
  if (entry === undefined || typeof name !== "string" || !HEADER_NAME.test(name)) {
    fail(scope, property, "headers must be listed with their names");
    return [];
  }
  if (SERVER_HEADERS.has(name.toLowerCase())) {
    fail(scope, property, `the server sets the header \`${name}\` itself`);
  }
  if (!isHere && evaluate(analysis, entry.value) === undefined) {
    fail(scope, entry.value, "write the headers in the call that creates the response");
  }
  return [{ name: name.toLowerCase(), value: entry.value }];
}

/** The last of several headers with the same name counts. */
function headersOf(scope: FunctionScope, init: Node): readonly Header[] {
  const { analysis } = scope.codegen;
  const node = namedOption(analysis, init, "headers");
  if (node === undefined) {
    return [];
  }
  const ref = resolveRef(analysis, node);
  if (ref?.kind !== "record" || hasSpread(ref.node)) {
    fail(scope, node, "write the headers as an object literal");
    return [];
  }
  const isHere = isWrittenHere(init) && isWrittenHere(node);
  const headers = ref.node.properties.flatMap((property) => headerOf(scope, property, isHere));
  return [...new Map(headers.map((header) => [header.name, header])).values()];
}

function headerLines(
  { codegen }: FunctionScope,
  name: string,
  parts: readonly TextPart[],
): readonly string[] {
  const end = `${use(codegen, "panio_http_end_header")}(conn, &text, start);`;
  return labeledText(codegen, `${name}: `, parts, end);
}

/**
 * An `await` can only be in the first value, whose lines run before the text begins. The text can
 * begin with lines that are known already.
 */
function lowerHeaders(
  scope: FunctionScope,
  [first, ...others]: readonly Header[],
  known = "",
): void {
  if (first === undefined) {
    scope.lines.push(...(known === "" ? [] : [`conn->headers = ${stringLiteral(known)};`]));
    return;
  }
  const lines = [
    ...headerLines(scope, first.name, lowerParts(scope, first.value)),
    ...others.flatMap(({ name, value }) => headerLines(scope, name, textParts(scope, value))),
  ];
  const begin = use(scope.codegen, "panio_text_begin");
  scope.lines.push(
    "{",
    "panio_text_t text;",
    `${begin}(&text, conn->header_buf, sizeof conn->header_buf);`,
    ...formatText(scope.codegen, flashPart(known)),
    ...lines,
    "if (text.cut) conn->cut = true;",
    "}",
    "conn->headers = conn->header_buf;",
  );
}

function lowerInit(scope: FunctionScope, init: Node, { contentType, live }: Reply): void {
  const status = { name: "status", type: U16, fallback: "200" };
  scope.lines.push(`conn->status = ${lowerOption(scope, init, status)};`);
  const headers = headersOf(scope, init);
  const names = new Set(headers.map(({ name }) => name));
  if (contentType !== undefined && names.has("content-type")) {
    scope.lines.push("conn->content_type = NULL;");
  }
  const isUncached = live?.kind === "sse" && !names.has("cache-control");
  lowerHeaders(scope, headers, isUncached ? NO_CACHE : "");
}

function lowerStatus(scope: FunctionScope, { node, fallback }: StatusArgument): void {
  const code = isMissing(scope, node) ? fallback : lowerAs(scope, node, U16);
  scope.lines.push(`conn->status = ${code};`);
}

function lowerHead(scope: FunctionScope, reply: Reply): void {
  const { init, contentType, live } = reply;
  if (contentType !== undefined) {
    scope.lines.push(`conn->content_type = ${stringLiteral(contentType)};`);
  }
  if (init !== undefined) {
    lowerInit(scope, init, reply);
  } else if (live?.kind === "sse") {
    lowerHeaders(scope, [], NO_CACHE);
  }
}

/** Puts what the call says into the connection, which is sent once the handler is done. */
function lowerReply(scope: FunctionScope, node: Node, reply: Reply): void {
  const { live, location, status } = reply;
  scope.lines.push(`${use(scope.codegen, "panio_http_answer")}(conn, 200, NULL);`);
  lowerReplyBody(scope, reply);
  lowerHead(scope, reply);
  if (location !== undefined) {
    lowerHeaders(scope, [{ name: "location", value: location }]);
  }
  if (status !== undefined) {
    lowerStatus(scope, status);
  }
  if (live !== undefined) {
    lowerLive(scope, node, live);
  }
}

/** A response that another function creates in the same connection. */
function passedResponse(scope: FunctionScope, node: Node): Expr {
  if (isAwaitExpression(node)) {
    return lowerAwait(scope, node);
  }
  if (!isCallExpression(node)) {
    return fail(scope, node, "create the response where the function returns it");
  }
  return isPromiseCall(scope.codegen.analysis, node)
    ? awaitCall(scope, node)
    : lowerCall(scope, node);
}

function lowerChoice(
  scope: FunctionScope,
  { condition, whenTrue, whenFalse }: ConditionalExpression,
): void {
  scope.lines.push(`if (${ungroup(lowerCondition(scope, condition))}) {`);
  lowerResponse(scope, whenTrue);
  scope.lines.push("} else {");
  lowerResponse(scope, whenFalse);
  scope.lines.push("}");
}

export function lowerResponse(scope: FunctionScope, node: Node): void {
  const target = unwrap(node);
  if (isConditionalExpression(target)) {
    lowerChoice(scope, target);
    return;
  }
  const reply = replyOf(scope.codegen.analysis, target);
  if (reply !== undefined) {
    lowerReply(scope, target, reply);
    return;
  }
  const { code } = passedResponse(scope, target);
  scope.lines.push(...(code === "" ? [] : [`${code};`]));
}
