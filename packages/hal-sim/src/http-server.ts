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
const WS_NORMAL_CLOSURE = 1000;
const WS_INTERNAL_ERROR = 1011;
export const EMPTY_SITE: HttpSite = { routes: [], handlers: new Map() };
const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache" };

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

interface Answer {
  readonly status: number;
  /** Absent once the request has become a WebSocket. */
  readonly response?: Response;
  /** Keeps the connection in use until it settles. */
  readonly live?: Promise<void>;
  readonly error?: string;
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
class BodyWriter {
  readonly readable: ReadableStream<Uint8Array>;
  readonly #capacity: number;
  readonly #waiters = new Waiters();
  /** Set while the response is open. */
  #controller: ReadableStreamDefaultController<Uint8Array> | undefined;

  constructor(client: AbortSignal, capacity: number) {
    this.#capacity = capacity;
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
      this.#controller?.enqueue(bytes);
    }
    await nextTurn();
    while (this.#isFull()) {
      await this.#waiters.wait();
    }
    return this.isOpen() ? ok(undefined) : err("closed");
  }

  end(): void {
    this.#controller?.close();
    this.#abandon();
  }

  #isFull(): boolean {
    return this.#controller !== undefined && (this.#controller.desiredSize ?? 0) <= 0;
  }

  #abandon(): void {
    this.#controller = undefined;
    this.#waiters.wake();
  }
}

/** One WebSocket: `app` is the side of the route handler. */
class SocketSession {
  readonly app: WsSocket;
  /** Settles once the handler has returned. */
  readonly finished: Promise<void>;
  /** Resolves to `false` when the handler has thrown. */
  readonly #handle: (socket: WsSocket) => Promise<boolean>;
  readonly #schedule: HttpHost["schedule"];
  readonly #capacity: number;
  readonly #inbox: WsMessage[] = [];
  readonly #receivers = new Set<(result: Result<WsMessage, WsError>) => void>();
  readonly #waiters = new Waiters();
  #finish: (() => void) | undefined;
  /** Set while the socket is open. */
  #client: Bun.ServerWebSocket<SocketSession> | undefined;

  constructor(
    handle: (socket: WsSocket) => Promise<boolean>,
    schedule: HttpHost["schedule"],
    capacity: number,
  ) {
    this.#handle = handle;
    this.#schedule = schedule;
    this.#capacity = capacity;
    this.finished = new Promise((resolve) => {
      this.#finish = resolve;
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
    this.#finish?.();
  }

  deliver(data: string | Uint8Array): void {
    const message: WsMessage =
      typeof data === "string" ? { kind: "text", data } : { kind: "binary", data: [...data] };
    const [receiver] = this.#receivers;
    if (receiver === undefined) {
      this.#inbox.push(message);
    } else {
      receiver(ok(message));
    }
  }

  drained(): void {
    this.#waiters.wake();
  }

  closed(): void {
    this.#client = undefined;
    this.#waiters.wake();
    for (const receiver of this.#receivers) {
      receiver(err("closed"));
    }
  }

  async #send(bytes: Uint8Array, text?: string): Promise<Result<void, WsError>> {
    if (bytes.length > this.#capacity) {
      return err("buffer_overflow");
    }
    const isQueued = this.#client?.send(text ?? bytes) === -1;
    await nextTurn();
    if (isQueued && this.app.isOpen()) {
      await this.#waiters.wait();
    }
    return this.app.isOpen() ? ok(undefined) : err("closed");
  }

  async #receive(timeout?: Duration): Promise<Result<WsMessage, WsError>> {
    const next = this.#inbox.shift();
    if (next !== undefined) {
      return ok(next);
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
    const client = this.#client;
    this.closed();
    client?.close(code);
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

async function readBody(request: Request, capacity: number): Promise<string> {
  const announced = Number(request.headers.get("content-length"));
  const bytes = announced > capacity ? undefined : await request.bytes();
  if (bytes === undefined || bytes.length > capacity) {
    const length = bytes?.length ?? announced;
    throw new HttpError(413, `the body has ${length} bytes, but rxBufferSize is ${capacity}`);
  }
  return new TextDecoder().decode(bytes);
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

function isUpgrade({ headers }: Request): boolean {
  return headers.get("upgrade")?.toLowerCase() === "websocket";
}

/** `undefined` outside `assetsDir`. */
function assetFile(assetsDir: string, pathname: string): string | undefined {
  try {
    const name = pathname === "/" ? "index.html" : decodeURIComponent(pathname);
    const file = path.join(assetsDir, name);
    return file.startsWith(assetsDir + path.sep) && !file.includes("\0") ? file : undefined;
  } catch {
    return undefined;
  }
}

function hasCopy({ headers }: Request, etag: string): boolean {
  const known = headers.get("if-none-match")?.split(",") ?? [];
  return known.map((tag) => tag.trim().replace(/^W\//u, "")).some((tag) => tag === etag);
}

async function serveAsset(
  request: Request,
  pathname: string,
  assetsDir: string | undefined,
): Promise<Response> {
  const name = assetsDir === undefined ? undefined : assetFile(assetsDir, pathname);
  const file = name === undefined ? undefined : Bun.file(name);
  if (file === undefined || !(await file.exists())) {
    throw new HttpError(404, `neither a route nor a static asset is at ${pathname}`);
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw notAllowed(request.method, ["GET", "HEAD"]);
  }
  const bytes = await file.bytes();
  const etag = `"${Bun.hash(bytes).toString(16)}"`;
  const headers = { etag, "cache-control": "no-cache" };
  return hasCopy(request, etag)
    ? new Response(null, { status: 304, headers })
    : new Response(bytes, { headers: { ...headers, "content-type": file.type } });
}

/** A server that is bound to a port of the host, with the limits of the firmware. */
class HttpSession {
  readonly #config: HttpServerConfig;
  readonly #site: HttpSite;
  readonly #observer: SessionObserver;
  readonly #server: Bun.Server<SocketSession>;
  #activeConnections = 0;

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
    return this.#activeConnections;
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
    if (this.#activeConnections >= maxConnections) {
      return toFailure(new HttpError(503, `all ${maxConnections} connections are in use`));
    }
    this.#changeConnections(1);
    const answer = await this.#answer(request, url);
    void this.#release(answer);
    return answer;
  }

  async #release({ live }: Answer): Promise<void> {
    await live;
    this.#changeConnections(-1);
  }

  #changeConnections(change: 1 | -1): void {
    this.#activeConnections += change;
    this.#observer.onConnections();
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
    if (!this.#observer.isOnline()) {
      throw new HttpError(503, "the board has no Wi-Fi link and is no access point");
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
    if (handlers.WS !== undefined && isUpgrade(request)) {
      return this.#upgrade(request, handlers.WS, { params });
    }
    const method = requireMethod(request.method, handlers);
    const handler = selectHandler(method, handlers);
    const body = await readBody(request, this.#config.rxBufferSize);
    const reply = await handler(toServerRequest(request, url, method, body), { params });
    return this.#reply(request, requireReply(reply, `${method} of ${route.file}`));
  }

  #upgrade(request: Request, handler: HttpSocketHandler, context: HttpRouteContext): Answer {
    this.#requireSpareConnection();
    const handle = async (socket: WsSocket): Promise<boolean> =>
      this.#hasRun(async () => handler(socket, context));
    const { schedule } = this.#observer;
    const session = new SocketSession(handle, schedule, this.#config.txBufferSize);
    if (!this.#server.upgrade(request, { data: session })) {
      throw new HttpError(400, "this is no WebSocket handshake");
    }
    return { status: 101, live: session.finished };
  }

  #reply(request: Request, { status, headers, body }: ServerReply): Answer {
    if (typeof body === "string") {
      return { status, response: new Response(this.#fit(body), { status, headers }) };
    }
    const init = { status, headers: { ...(body.kind === "sse" && SSE_HEADERS), ...headers } };
    if (request.method === "HEAD") {
      return { status, response: new Response(null, init) };
    }
    this.#requireSpareConnection();
    const writer = new BodyWriter(request.signal, this.#config.txBufferSize);
    const live = this.#stream(body, writer);
    return { status, response: new Response(writer.readable, init), live };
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

  /** Streams and WebSockets leave the last connection to requests that end. */
  #requireSpareConnection(): void {
    const { maxConnections } = this.#config;
    if (maxConnections > 1 && this.#activeConnections >= maxConnections) {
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

  /** Later starts fail. Resolves once the port is free. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#stop();
  }

  async #start(config: HttpServerConfig): Promise<Result<void, HttpServerError>> {
    if (this.#disposed) {
      return err("closed");
    }
    if (this.#run !== undefined) {
      return err("already_running");
    }
    const run = Symbol("run");
    this.#run = run;
    const site = (await this.#options.site?.()) ?? EMPTY_SITE;
    if (this.#run !== run) {
      return err("closed");
    }
    return this.#listen(config, site);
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
