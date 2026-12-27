import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  type Duration,
  type HttpServerConfig,
  type HttpServerError,
  type HttpServerHal,
  type HttpServerMethod,
  type JsonError,
  type Result,
  type RouteMatch,
  type ServerBody,
  type ServerReply,
  type ServerRequest,
  type SseEvent,
  type WsError,
  type WsMessage,
  type WsSocket,
  err,
  matchRoute,
  ok,
} from "@0xp/panio/hal";

import type {
  HttpExchange,
  HttpHost,
  HttpRouteContext,
  HttpRouteHandler,
  HttpRouteHandlers,
  HttpRouteInfo,
  HttpServerSnapshot,
  HttpServerState,
  HttpSite,
  HttpSocketHandler,
  VirtualHttpOptions,
  VirtualHttpPorts,
} from "./types.ts";
import { errorMessage, isFields } from "./worker-protocol.ts";

const HOSTNAME = "127.0.0.1";
const FIRST_UNPRIVILEGED_PORT = 1024;
const EXCHANGE_CAPACITY = 50;
/** For the whole body of a request. */
const BODY_DEADLINE_MS = 2000;
const WS_NORMAL_CLOSURE = 1000;
const WS_TOO_BIG = 1009;
const WS_INTERNAL_ERROR = 1011;
/** Counted for every queued message, so that empty ones cannot pile up either. */
const WS_FRAME_HEADER_BYTES = 6;
const MIN_INBOX_BYTES = 4096;
export const EMPTY_SITE: HttpSite = { routes: [], handlers: new Map() };
const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache" };
const IGNORED_ASSETS: readonly string[] = [".DS_Store", "Thumbs.db"];

/** The types that the firmware sends. */
const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};

export const HTTP_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const satisfies readonly HttpServerMethod[];

type LiveBody = Exclude<ServerBody, string>;

/** A stream or WebSocket, which outlasts its request. */
interface LiveConnection {
  /** Settles once either side has closed it, even if the handler still runs. */
  readonly ended: Promise<void>;
  /** For a link that is gone, so without a farewell. */
  readonly cut: () => void;
}

interface Answer {
  readonly status: number;
  /** Absent once the request has become a WebSocket. */
  readonly response?: Response;
  /** Keeps the connection in use until it has ended. */
  readonly live?: LiveConnection;
  readonly error?: string;
}

type BodyReader = Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel">;

interface QueuedMessage {
  readonly message: WsMessage;
  readonly bytes: number;
}

interface AssetEntry {
  /** Without links. */
  readonly file: string;
  readonly stats: Stats;
}

/** What a running server reports to its owner. */
interface SessionObserver extends HttpHost {
  readonly onError: (error: unknown) => void;
  readonly onExchange: (exchange: HttpExchange) => void;
  readonly onConnections: () => void;
}

/** Turns a request down. */
class HttpError extends Error {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;

  constructor(status: number, message: string, headers: Readonly<Record<string, string>> = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.headers = headers;
  }
}

function toFailure({ status, message, headers }: HttpError): Answer {
  const response = new Response(`${message}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...headers },
  });
  return { status, response, error: message };
}

function encode(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

/** Lets the network run, so that an app cannot starve it by writing in a loop. */
async function nextTurn(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** Tasks that wait for the client to take data. */
class Waiters {
  readonly #resolvers = new Set<() => void>();

  async wait(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#resolvers.add(resolve);
    });
  }

  wake(): void {
    for (const resolve of this.#resolvers) {
      resolve();
    }
    this.#resolvers.clear();
  }
}

/** Body of a response that the app writes while the client reads it. */
class BodyWriter implements LiveConnection {
  readonly readable: ReadableStream<Uint8Array>;
  readonly ended: Promise<void>;
  readonly #capacity: number;
  readonly #waiters = new Waiters();
  /** Set while the response is open. */
  #controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  #end: (() => void) | undefined;

  constructor(client: AbortSignal, capacity: number) {
    this.#capacity = capacity;
    this.ended = new Promise((resolve) => {
      this.#end = resolve;
    });
    this.readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#controller = controller;
      },
      pull: () => this.#waiters.wake(),
      cancel: () => this.#abandon(),
    });
    client.addEventListener("abort", () => this.#abandon(), { once: true });
    if (client.aborted) {
      this.#abandon();
    }
  }

  isOpen(): boolean {
    return this.#controller !== undefined;
  }

  async write(text: string): Promise<Result<void, HttpServerError>> {
    const bytes = encode(text);
    if (bytes.length > this.#capacity) {
      return err("buffer_overflow");
    }
    if (bytes.length > 0) {
      this.#attempt((controller) => controller.enqueue(bytes));
    }
    await nextTurn();
    while (this.#isFull()) {
      await this.#waiters.wait();
    }
    return this.isOpen() ? ok(undefined) : err("closed");
  }

  end(): void {
    this.#attempt((controller) => controller.close());
    this.#abandon();
  }

  /** Gives no reason, because Bun would print it. */
  cut(): void {
    this.#attempt((controller) => controller.error());
    this.#abandon();
  }

  /** The stream may be closed already when the client has just left. */
  #attempt(act: (controller: ReadableStreamDefaultController<Uint8Array>) => void): void {
    try {
      if (this.#controller !== undefined) {
        act(this.#controller);
      }
    } catch {
      this.#abandon();
    }
  }

  #isFull(): boolean {
    return this.#controller !== undefined && (this.#controller.desiredSize ?? 0) <= 0;
  }

  #abandon(): void {
    this.#controller = undefined;
    this.#waiters.wake();
    this.#end?.();
  }
}

/** One WebSocket: `app` is the side of the route handler. */
class SocketSession implements LiveConnection {
  readonly app: WsSocket;
  readonly ended: Promise<void>;
  /** Resolves to `false` when the handler has thrown. */
  readonly #handle: (socket: WsSocket) => Promise<boolean>;
  readonly #schedule: HttpHost["schedule"];
  readonly #capacity: number;
  readonly #inboxCapacity: number;
  readonly #inbox: QueuedMessage[] = [];
  #inboxBytes = 0;
  readonly #receivers = new Set<(result: Result<WsMessage, WsError>) => void>();
  readonly #waiters = new Waiters();
  /** Set from a send that the client is too slow for until `drained`. */
  #isBackpressured = false;
  #end: (() => void) | undefined;
  /** Set while the socket is open. */
  #client: Bun.ServerWebSocket<SocketSession> | undefined;

  constructor(
    handle: (socket: WsSocket) => Promise<boolean>,
    schedule: HttpHost["schedule"],
    { rxBufferSize, txBufferSize }: HttpServerConfig,
  ) {
    this.#handle = handle;
    this.#schedule = schedule;
    this.#capacity = txBufferSize;
    this.#inboxCapacity = Math.max(rxBufferSize * 4, MIN_INBOX_BYTES);
    this.ended = new Promise((resolve) => {
      this.#end = resolve;
    });
    this.app = {
      send: async (text) => this.#send(encode(text), text),
      sendBytes: async (data) => this.#send(Uint8Array.from(data)),
      receive: async (timeout) => this.#receive(timeout),
      close: async () => this.#close(WS_NORMAL_CLOSURE),
      isOpen: () => this.#client !== undefined,
    };
  }

  async open(client: Bun.ServerWebSocket<SocketSession>): Promise<void> {
    this.#client = client;
    const isDone = await this.#handle(this.app);
    this.#close(isDone ? WS_NORMAL_CLOSURE : WS_INTERNAL_ERROR);
  }

  deliver(data: string | Uint8Array): void {
    if (!this.app.isOpen()) {
      return;
    }
    const message: WsMessage =
      typeof data === "string" ? { kind: "text", data } : { kind: "binary", data: [...data] };
    const [receiver] = this.#receivers;
    if (receiver === undefined) {
      const { length } = typeof data === "string" ? encode(data) : data;
      this.#queue({ message, bytes: length + WS_FRAME_HEADER_BYTES });
    } else {
      receiver(ok(message));
    }
  }

  drained(): void {
    this.#isBackpressured = false;
    this.#waiters.wake();
  }

  /** The app can still receive what the client has sent before. */
  closed(): void {
    this.#client = undefined;
    this.drained();
    for (const receiver of this.#receivers) {
      receiver(err("closed"));
    }
    this.#end?.();
  }

  cut(): void {
    this.#leave()?.terminate();
  }

  #queue(queued: QueuedMessage): void {
    this.#inboxBytes += queued.bytes;
    if (this.#inboxBytes > this.#inboxCapacity) {
      this.#close(WS_TOO_BIG);
    } else {
      this.#inbox.push(queued);
    }
  }

  async #send(bytes: Uint8Array, text?: string): Promise<Result<void, WsError>> {
    if (bytes.length > this.#capacity) {
      return err("buffer_overflow");
    }
    const sent = this.#client?.send(text ?? bytes);
    this.#isBackpressured ||= sent === -1;
    await nextTurn();
    /* Bun returns 0 for a message that it has dropped, but also for an empty one. */
    const isDropped = sent === 0 && bytes.length > 0;
    return isDropped && this.app.isOpen() ? err("io_error") : this.#untilDrained();
  }

  async #untilDrained(): Promise<Result<void, WsError>> {
    while (this.#isBackpressured && this.app.isOpen()) {
      await this.#waiters.wait();
    }
    return this.app.isOpen() ? ok(undefined) : err("closed");
  }

  async #receive(timeout?: Duration): Promise<Result<WsMessage, WsError>> {
    const next = this.#inbox.shift();
    if (next !== undefined) {
      this.#inboxBytes -= next.bytes;
      return ok(next.message);
    }
    if (!this.app.isOpen()) {
      return err("closed");
    }
    return new Promise((resolve) => {
      const receiver = (result: Result<WsMessage, WsError>): void => {
        this.#receivers.delete(receiver);
        resolve(result);
      };
      this.#receivers.add(receiver);
      if (timeout !== undefined) {
        this.#schedule(timeout.us, () => receiver(err("timeout")));
      }
    });
  }

  #close(code: number): void {
    this.#leave()?.close(code);
  }

  /** Drops what the app has not received. Returns the client if the socket was open. */
  #leave(): Bun.ServerWebSocket<SocketSession> | undefined {
    const client = this.#client;
    this.#inbox.length = 0;
    this.closed();
    return client;
  }
}

/** `undefined` when a field would break out of its line. */
function formatEvent({ event, id, retryMs, data }: SseEvent): string | undefined {
  if (/[\r\n]/u.test(`${event ?? ""}${id ?? ""}`)) {
    return undefined;
  }
  const lines = [
    ...(event === undefined ? [] : [`event: ${event}`]),
    ...(id === undefined ? [] : [`id: ${id}`]),
    ...(retryMs === undefined ? [] : [`retry: ${retryMs}`]),
    ...data.split(/\r\n|\r|\n/u).map((line) => `data: ${line}`),
  ];
  return `${lines.join("\n")}\n\n`;
}

async function writeBody(body: LiveBody, writer: BodyWriter): Promise<void> {
  const isOpen = (): boolean => writer.isOpen();
  if (body.kind === "stream") {
    await body.write({ write: async (chunk) => writer.write(chunk), isOpen });
    return;
  }
  const send = async (event: SseEvent): Promise<Result<void, HttpServerError>> => {
    const text = formatEvent(event);
    return text === undefined ? err("io_error") : writer.write(text);
  };
  await body.write({ send, isOpen });
}

function isBody(value: unknown): value is ServerBody {
  if (typeof value === "string") {
    return true;
  }
  const isLive = isFields(value) && (value["kind"] === "stream" || value["kind"] === "sse");
  return isLive && typeof value["write"] === "function";
}

function isReply(value: unknown): value is ServerReply {
  return (
    isFields(value) &&
    Number.isInteger(value["status"]) &&
    isFields(value["headers"]) &&
    isBody(value["body"])
  );
}

/** Bun has a global `Response`, so a missing import fails only here. */
function requireReply(value: unknown, source: string): ServerReply {
  if (isReply(value)) {
    return value;
  }
  const got = value instanceof Response ? "the global Response of the host" : Bun.inspect(value);
  const hint = `import { Response } from "@0xp/panio/std/http"`;
  throw new TypeError(`${source} returned ${got}, expected a Response of Panio: ${hint}`);
}

function isServerMethod(method: string): method is HttpServerMethod {
  return HTTP_METHODS.some((known) => known === method);
}

/** `GET` also answers `HEAD`, and opens the WebSocket of a route. */
function allowedMethods(handlers: HttpRouteHandlers): readonly HttpServerMethod[] {
  return HTTP_METHODS.filter(
    (method) =>
      handlers[method] !== undefined ||
      (method === "HEAD" && handlers.GET !== undefined) ||
      (method === "GET" && handlers.WS !== undefined),
  );
}

function selectHandler(method: HttpServerMethod, handlers: HttpRouteHandlers): HttpRouteHandler {
  const handler = handlers[method] ?? (method === "HEAD" ? handlers.GET : undefined);
  if (handler !== undefined) {
    return handler;
  }
  if (method === "GET" && handlers.WS !== undefined) {
    throw new HttpError(426, "this route is a WebSocket", { upgrade: "websocket" });
  }
  throw notAllowed(method, allowedMethods(handlers));
}

function notAllowed(method: string, allowed: readonly HttpServerMethod[]): HttpError {
  return new HttpError(405, `${method} is not allowed`, { allow: allowed.join(", ") });
}

function requireMethod(method: string, handlers: HttpRouteHandlers): HttpServerMethod {
  if (!isServerMethod(method)) {
    throw notAllowed(method, allowedMethods(handlers));
  }
  return method;
}

function bodyTooBig(length: number, capacity: number): HttpError {
  return new HttpError(413, `the body has ${length} bytes, but rxBufferSize is ${capacity}`);
}

async function readChunks(reader: BodyReader, capacity: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    chunks.push(next.value);
    length += next.value.length;
    if (length > capacity) {
      await reader.cancel();
      throw bodyTooBig(length, capacity);
    }
  }
  return Buffer.concat(chunks);
}

/** Returns what has arrived by the deadline. */
async function readInTime(reader: BodyReader, capacity: number): Promise<Uint8Array> {
  const deadline = setTimeout(() => void reader.cancel(), BODY_DEADLINE_MS);
  try {
    return await readChunks(reader, capacity);
  } finally {
    clearTimeout(deadline);
  }
}

async function readBody({ headers, body, signal }: Request, capacity: number): Promise<string> {
  const announced = Number(headers.get("content-length"));
  if (announced > capacity) {
    throw bodyTooBig(announced, capacity);
  }
  if (body === null) {
    return "";
  }
  try {
    const bytes = await readInTime(body.getReader(), capacity);
    if (bytes.length < announced) {
      throw new HttpError(408, `only ${bytes.length} of ${announced} bytes of the body arrived`);
    }
    return new TextDecoder().decode(bytes);
  } catch (error) {
    throw signal.aborted ? new HttpError(400, "the client left before the body arrived") : error;
  }
}

/** Checks the syntax only; the firmware also checks the shape. */
function parseJson(text: string) {
  try {
    return ok(JSON.parse(text));
  } catch {
    return err<JsonError>("invalid_json");
  }
}

function toServerRequest(
  { headers }: Request,
  { pathname, search, searchParams }: URL,
  method: HttpServerMethod,
  body: string,
): ServerRequest {
  return {
    method,
    path: pathname,
    url: `${pathname}${search}`,
    query: (name) => searchParams.get(name) ?? undefined,
    header: (name) => headers.get(name) ?? undefined,
    text: () => body,
    json: () => parseJson(body),
  };
}

function listHeader({ headers }: Request, name: string): readonly string[] {
  return (
    headers
      .get(name)
      ?.split(",")
      .map((item) => item.trim()) ?? []
  );
}

function hasToken(request: Request, name: string, token: string): boolean {
  return listHeader(request, name).some((item) => item.toLowerCase() === token);
}

function isUpgrade(request: Request): boolean {
  return (
    request.method === "GET" &&
    hasToken(request, "upgrade", "websocket") &&
    hasToken(request, "connection", "upgrade")
  );
}

function decodePath(pathname: string): string | undefined {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
}

/** Follows links, but not out of `root`, which has none itself. */
async function openEntry(root: string, name: string): Promise<AssetEntry | undefined> {
  try {
    const file = await realpath(path.join(root, name));
    const isInside = file === root || file.startsWith(root + path.sep);
    return isInside ? { file, stats: await stat(file) } : undefined;
  } catch {
    return undefined;
  }
}

async function resolveLinks(directory: string): Promise<string | undefined> {
  try {
    return await realpath(directory);
  } catch {
    return undefined;
  }
}

/** A directory stands for its `index.html`. */
async function findAsset(assetsDir: string, pathname: string): Promise<string | undefined> {
  const name = decodePath(pathname);
  const root = await resolveLinks(assetsDir);
  if (name === undefined || root === undefined) {
    return undefined;
  }
  const entry = await openEntry(root, name);
  const asset = entry?.stats.isDirectory()
    ? await openEntry(root, path.join(name, "index.html"))
    : entry;
  if (asset === undefined || IGNORED_ASSETS.includes(path.basename(asset.file))) {
    return undefined;
  }
  return asset.stats.isFile() ? asset.file : undefined;
}

function hasCopy(request: Request, etag: string): boolean {
  const known = listHeader(request, "if-none-match").map((tag) => tag.replace(/^W\//u, ""));
  return known.includes("*") || known.includes(etag);
}

async function serveAsset(
  request: Request,
  pathname: string,
  assetsDir: string | undefined,
): Promise<Response> {
  const file = assetsDir === undefined ? undefined : await findAsset(assetsDir, pathname);
  if (file === undefined) {
    throw new HttpError(404, `neither a route nor a static asset is at ${pathname}`);
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw notAllowed(request.method, ["GET", "HEAD"]);
  }
  const bytes = await Bun.file(file).bytes();
  const etag = `"${Bun.hash(bytes).toString(16)}"`;
  const headers = { etag, "cache-control": "no-cache" };
  if (hasCopy(request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  const type = MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  return new Response(bytes, { headers: { ...headers, "content-type": type } });
}

/** A server that is bound to a port of the host, with the limits of the firmware. */
class HttpSession {
  readonly #config: HttpServerConfig;
  readonly #site: HttpSite;
  readonly #observer: SessionObserver;
  readonly #server: Bun.Server<SocketSession>;
  /** Those in use. A stream or WebSocket is known as soon as it has started. */
  readonly #connections = new Map<Request, LiveConnection | undefined>();

  /** Throws when the port is taken. */
  constructor(port: number, config: HttpServerConfig, site: HttpSite, observer: SessionObserver) {
    this.#config = config;
    this.#site = site;
    this.#observer = observer;
    this.#server = Bun.serve<SocketSession>({
      hostname: HOSTNAME,
      port,
      idleTimeout: 0,
      fetch: async (request) => this.#serve(request),
      websocket: {
        idleTimeout: 0,
        maxPayloadLength: config.rxBufferSize,
        open: async (client) => client.data.open(client),
        message: (client, data) => client.data.deliver(data),
        drain: (client) => client.data.drained(),
        close: (client) => client.data.closed(),
      },
    });
  }

  get port(): number {
    return this.#server.port ?? 0;
  }

  get activeConnections(): number {
    return this.#connections.size;
  }

  /** Ends the streams and WebSockets. Later requests can start new ones. */
  cut(): void {
    for (const live of this.#connections.values()) {
      live?.cut();
    }
  }

  /** Cuts every connection. The port is free right away. */
  async stop(): Promise<void> {
    await this.#server.stop(true);
  }

  async #serve(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    const { status, response, error } = await this.#admit(request, url);
    this.#observer.onExchange({
      method: request.method,
      url: `${url.pathname}${url.search}`,
      status,
      ...(error !== undefined && { error }),
    });
    return response;
  }

  async #admit(request: Request, url: URL): Promise<Answer> {
    const { maxConnections } = this.#config;
    if (this.#connections.size >= maxConnections) {
      return toFailure(new HttpError(503, `all ${maxConnections} connections are in use`));
    }
    this.#connections.set(request, undefined);
    this.#observer.onConnections();
    request.signal.addEventListener("abort", () => this.#free(request), { once: true });
    const answer = await this.#answer(request, url);
    void this.#release(request, answer);
    return answer;
  }

  async #release(request: Request, { live }: Answer): Promise<void> {
    await live?.ended;
    this.#free(request);
  }

  /** Does nothing the second time: a client may leave before its handler has returned. */
  #free(request: Request): void {
    if (this.#connections.delete(request)) {
      this.#observer.onConnections();
    }
  }

  async #answer(request: Request, url: URL): Promise<Answer> {
    try {
      return await this.#dispatch(request, url);
    } catch (error) {
      if (error instanceof HttpError) {
        return toFailure(error);
      }
      this.#observer.onError(error);
      return toFailure(new HttpError(500, errorMessage(error)));
    }
  }

  async #dispatch(request: Request, url: URL): Promise<Answer> {
    this.#requireLink();
    if (request.headers.has("transfer-encoding")) {
      throw new HttpError(501, "the board needs a content-length and reads no chunked bodies");
    }
    const match = matchRoute(this.#site.routes, url.pathname);
    if (match === undefined) {
      const response = await serveAsset(request, url.pathname, this.#site.assetsDir);
      return { status: response.status, response };
    }
    return this.#call(request, url, match);
  }

  async #call(request: Request, url: URL, { route, params }: RouteMatch): Promise<Answer> {
    const handlers = this.#site.handlers.get(route.file) ?? {};
    if (isUpgrade(request)) {
      return this.#upgrade(request, handlers.WS, { params });
    }
    const method = requireMethod(request.method, handlers);
    const handler = selectHandler(method, handlers);
    const body = await readBody(request, this.#config.rxBufferSize);
    const reply = await handler(toServerRequest(request, url, method, body), { params });
    return this.#reply(request, requireReply(reply, `${method} of ${route.file}`));
  }

  #upgrade(
    request: Request,
    handler: HttpSocketHandler | undefined,
    context: HttpRouteContext,
  ): Answer {
    if (handler === undefined) {
      throw new HttpError(400, "this route is no WebSocket");
    }
    this.#requireSpareConnection();
    const handle = async (socket: WsSocket): Promise<boolean> =>
      this.#hasRun(async () => handler(socket, context));
    const live = new SocketSession(handle, this.#observer.schedule, this.#config);
    this.#connections.set(request, live);
    if (!this.#server.upgrade(request, { data: live })) {
      throw new HttpError(400, "this is no WebSocket handshake");
    }
    return { status: 101, live };
  }

  #reply(request: Request, { status, headers, body }: ServerReply): Answer {
    if (typeof body === "string") {
      return { status, response: new Response(this.#fit(body), { status, headers }) };
    }
    const init = { status, headers: { ...(body.kind === "sse" && SSE_HEADERS), ...headers } };
    if (request.method === "HEAD") {
      return { status, response: new Response(null, init) };
    }
    this.#requireLink();
    this.#requireSpareConnection();
    const live = new BodyWriter(request.signal, this.#config.txBufferSize);
    const response = new Response(live.readable, init);
    this.#connections.set(request, live);
    void this.#stream(body, live);
    return { status, response, live };
  }

  /** As bytes, because Bun would add a `content-type` to a string. */
  #fit(body: string): Uint8Array<ArrayBuffer> | null {
    const { txBufferSize } = this.#config;
    const bytes = encode(body);
    if (bytes.length > txBufferSize) {
      throw new RangeError(
        `the reply has ${bytes.length} bytes, but txBufferSize is ${txBufferSize}`,
      );
    }
    return bytes.length === 0 ? null : bytes;
  }

  #requireLink(): void {
    if (!this.#observer.isOnline()) {
      throw new HttpError(503, "the board has no Wi-Fi link and is no access point");
    }
  }

  /** Streams and WebSockets leave the last connection to requests that end. */
  #requireSpareConnection(): void {
    const { maxConnections } = this.#config;
    if (maxConnections > 1 && this.#connections.size >= maxConnections) {
      throw new HttpError(503, `a stream cannot take the last of ${maxConnections} connections`);
    }
  }

  async #stream(body: LiveBody, writer: BodyWriter): Promise<void> {
    await this.#hasRun(async () => writeBody(body, writer));
    writer.end();
  }

  /** Reports what the app throws. */
  async #hasRun(task: () => Promise<unknown>): Promise<boolean> {
    try {
      await task();
      return true;
    } catch (error) {
      this.#observer.onError(error);
      return false;
    }
  }
}

function hostPorts(asked: number, { port, preferredPort = 0 }: VirtualHttpPorts): number[] {
  const wanted = port ?? (asked < FIRST_UNPRIVILEGED_PORT ? 0 : asked);
  return wanted === 0 ? [preferredPort, 0] : [wanted];
}

function describeRoutes({ routes, handlers }: HttpSite): readonly HttpRouteInfo[] {
  return routes.map(({ file, path: route }) => {
    const { WS, ...methods } = handlers.get(file) ?? {};
    const names = HTTP_METHODS.filter((method) => methods[method] !== undefined);
    return { path: route, methods: WS === undefined ? names : [...names, "WS"] };
  });
}

/** Serves the routes and assets of an app on a real port of the host. */
export class VirtualHttpServer {
  readonly hal: HttpServerHal;
  readonly #host: HttpHost;
  readonly #options: VirtualHttpOptions;
  readonly #requests: HttpServerSnapshot["requests"][number][] = [];
  /** Those of the last start. */
  #firmwarePort: number | undefined;
  #site = EMPTY_SITE;
  /** Identifies a start until the server is stopped. */
  #run: symbol | undefined;
  #session: HttpSession | undefined;
  #disposed = false;

  constructor(host: HttpHost, options: VirtualHttpOptions = {}) {
    this.#host = host;
    this.#options = options;
    this.hal = {
      start: async (config) => this.#start(config),
      stop: async () => this.#stop(),
      isRunning: () => this.#session !== undefined,
      port: () => this.#session?.port ?? 0,
    };
  }

  /** `undefined` until the app has started the server. */
  snapshot(): HttpServerSnapshot | undefined {
    return this.#firmwarePort === undefined
      ? undefined
      : { ...this.#state(this.#firmwarePort), requests: [...this.#requests] };
  }

  /** Ends the streams and WebSockets when the board has lost its last link. */
  cut(): void {
    this.#session?.cut();
  }

  /** Later starts fail. Resolves once the port is free. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#stop();
  }

  async #start(config: HttpServerConfig): Promise<Result<void, HttpServerError>> {
    if (this.#disposed || this.#run !== undefined) {
      return err(this.#disposed ? "closed" : "already_running");
    }
    const run = Symbol("run");
    this.#run = run;
    const site = await this.#loadSite();
    if (this.#run !== run) {
      return err("closed");
    }
    if (site === undefined) {
      this.#run = undefined;
      return err("io_error");
    }
    return this.#listen(config, site);
  }

  /** `undefined` after a failure, which it has reported. */
  async #loadSite(): Promise<HttpSite | undefined> {
    try {
      return (await this.#options.site?.()) ?? EMPTY_SITE;
    } catch (error) {
      this.#options.onError?.(error);
      return undefined;
    }
  }

  #listen(config: HttpServerConfig, site: HttpSite): Result<void, HttpServerError> {
    this.#firmwarePort = config.port;
    this.#site = site;
    this.#session = this.#bind(config, site);
    if (this.#session === undefined) {
      this.#run = undefined;
    }
    this.#report();
    return this.#session === undefined ? err("bind_failed") : ok(undefined);
  }

  #bind(config: HttpServerConfig, site: HttpSite): HttpSession | undefined {
    const observer = this.#observe();
    let reason: unknown;
    for (const port of hostPorts(config.port, this.#options)) {
      try {
        return new HttpSession(port, config, site, observer);
      } catch (error) {
        reason = error;
      }
    }
    const message = `the HTTP server has no port on this machine: ${errorMessage(reason)}`;
    observer.onError(new Error(message, { cause: reason }));
    return undefined;
  }

  #observe(): SessionObserver {
    const run = this.#run;
    const ifCurrent = (report: () => void): void => {
      if (this.#run === run) {
        report();
      }
    };
    return {
      ...this.#host,
      onError: (error) => this.#options.onError?.(error),
      onExchange: (exchange) => ifCurrent(() => this.#log(exchange)),
      onConnections: () => ifCurrent(() => this.#report()),
    };
  }

  async #stop(): Promise<void> {
    const session = this.#session;
    this.#run = undefined;
    this.#session = undefined;
    if (session !== undefined) {
      const stopped = session.stop();
      this.#report();
      await stopped;
    }
  }

  #state(firmwarePort: number): HttpServerState {
    const port = this.hal.port();
    return {
      running: this.hal.isRunning(),
      port,
      firmwarePort,
      url: port === 0 ? null : `http://${HOSTNAME}:${port}`,
      routes: describeRoutes(this.#site),
      activeConnections: this.#session?.activeConnections ?? 0,
    };
  }

  #report(): void {
    this.#host.emit({ type: "http_server", ...this.#state(this.#firmwarePort ?? 0) });
  }

  #log(exchange: HttpExchange): void {
    this.#requests.push({ ...exchange, timestampMs: this.#host.nowMs() });
    this.#requests.splice(0, this.#requests.length - EXCHANGE_CAPACITY);
    this.#host.emit({ type: "http_request", ...exchange });
  }
}
