import {
  type ChunkWriter,
  type Hal,
  type HttpServerConfig,
  type HttpServerError,
  type HttpServerHal,
  type Result,
  type ServerBody,
  type ServerReply,
  type SseWriter,
  type WifiRef,
  type bool,
  type u16,
  err,
} from "@0xp/panio/hal";

import type { HalDevice, HttpServerOptions, RedirectStatus, ResponseInit } from "./types.ts";

export type {
  ChunkWriter,
  HttpServerError,
  HttpServerMethod,
  JsonError,
  ServerRequest as Request,
  SseEvent,
  SseWriter,
  WsError,
  WsMessage,
  WsSocket,
} from "@0xp/panio/hal";
export type { HttpServerOptions, ResponseInit, RouteContext } from "./types.ts";

function withContentType(contentType: string, init?: ResponseInit): ResponseInit {
  return { ...init, headers: { "content-type": contentType, ...init?.headers } };
}

/** Of names that differ in case only, the last one wins. */
function lowercase(headers: ResponseInit["headers"] = {}): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
}

export class Response implements ServerReply {
  readonly status: u16;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: ServerBody;

  constructor(body: ServerBody = "", { status = 200, headers }: ResponseInit = {}) {
    this.status = status;
    this.headers = lowercase(headers);
    this.body = body;
  }

  static text(body: string, init?: ResponseInit): Response {
    return new Response(body, withContentType("text/plain; charset=utf-8", init));
  }

  static html(body: string, init?: ResponseInit): Response {
    return new Response(body, withContentType("text/html; charset=utf-8", init));
  }

  static json(data: object | string | number | boolean | null, init?: ResponseInit): Response {
    const body = JSON.stringify(data);
    return new Response(body, withContentType("application/json", init));
  }

  static redirect(location: string, status: RedirectStatus = 302): Response {
    return new Response("", { status, headers: { location } });
  }

  /** Sends what `write` produces while it runs. */
  static stream(write: (writer: ChunkWriter) => Promise<void>, init?: ResponseInit): Response {
    return new Response({ kind: "stream", write }, init);
  }

  /** Sends Server-Sent Events while `write` runs. */
  static sse(write: (writer: SseWriter) => Promise<void>, init?: ResponseInit): Response {
    return new Response({ kind: "sse", write }, withContentType("text/event-stream", init));
  }
}

/** Serves the route files under `api.path` over a Wi-Fi station link or access point. */
export class HttpServer implements HalDevice {
  readonly radio: WifiRef;
  readonly #config: HttpServerConfig;
  #hal: HttpServerHal | undefined;

  constructor(radio: WifiRef, options: HttpServerOptions = {}) {
    const { port = 80, maxConnections = 4, rxBufferSize = 2048, txBufferSize = 1024 } = options;
    this.radio = radio;
    this.#config = { port, maxConnections, rxBufferSize, txBufferSize };
  }

  attachHal({ httpServer }: Hal): void {
    this.#hal = httpServer;
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  async start(): Promise<Result<void, HttpServerError>> {
    return this.#hal?.start(this.#config) ?? err("no_wifi");
  }

  async stop(): Promise<void> {
    await this.#hal?.stop();
  }

  isRunning(): bool {
    return this.#hal?.isRunning() ?? false;
  }

  /** 0 while stopped. */
  port(): u16 {
    return this.#hal?.port() ?? 0;
  }
}
