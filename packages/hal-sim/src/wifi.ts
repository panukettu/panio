import {
  type HttpRequest,
  type HttpResponse,
  type Result,
  type WifiConnection,
  type WifiError,
  type WifiHal,
  asI8,
  asU16,
  createEventSource,
  err,
  ok,
} from "@0xp/panio/hal";

import type {
  EmitEvent,
  VirtualWifiOptions,
  WifiExchange,
  WifiReply,
  WifiRoute,
  WifiSetup,
  WifiSnapshot,
  WifiState,
} from "./types.ts";

const EXCHANGE_CAPACITY = 50;
const DEFAULTS: WifiSetup = {
  ip: "192.168.4.2",
  rssi: -48,
  joinError: undefined,
  allowRealFetch: false,
};

async function fetchReal({ method, url, body, contentType }: HttpRequest): Promise<WifiReply> {
  try {
    const response = await fetch(url, {
      method,
      ...(body !== undefined && { body }),
      ...(contentType !== undefined && { headers: { "content-type": contentType } }),
    });
    return { status: response.status, body: await response.text() };
  } catch {
    return "connect_failed";
  }
}

function receive(reply: WifiReply, maxResponseBytes: number): Result<HttpResponse, WifiError> {
  if (typeof reply === "string") {
    return err(reply);
  }
  const { length } = new TextEncoder().encode(reply.body);
  return length > maxResponseBytes
    ? err("buffer_overflow")
    : ok({ status: asU16(reply.status), body: reply.body, length });
}

/** Station and access point in one. A lost link stays down until the app joins again. */
export class VirtualWifi {
  readonly hal: WifiHal;
  readonly #emit: EmitEvent;
  readonly #nowMs: () => number;
  readonly #routes = new Map<string, WifiRoute>();
  readonly #exchanges: WifiExchange[] = [];
  readonly #connected = createEventSource("wifi.connected");
  readonly #disconnected = createEventSource("wifi.disconnected");
  #setup: WifiSetup;
  /** Set while the link is up. */
  #ssid: string | undefined;
  /** A `connect` or a request is running. */
  #busy = false;

  constructor(emit: EmitEvent, nowMs: () => number, options: VirtualWifiOptions = {}) {
    const { routes = [], ...setup } = options;
    this.#emit = emit;
    this.#nowMs = nowMs;
    this.#setup = { ...DEFAULTS, ...setup };
    for (const route of routes) {
      this.#addRoute(route);
    }
    this.hal = {
      connect: async (ssid) => this.#connect(ssid),
      disconnect: async () => this.drop(),
      isConnected: () => this.#isUp(),
      rssi: () => (this.#isUp() ? asI8(this.#setup.rssi) : 0),
      ip: () => (this.#isUp() ? this.#setup.ip : "0.0.0.0"),
      http: async (request) => this.#http(request),
      connected: this.#connected.source,
      disconnected: this.#disconnected.source,
    };
  }

  configure(change: Partial<WifiSetup>): void {
    this.#setup = { ...this.#setup, ...change };
    this.#report();
  }

  setRoute(route: WifiRoute): void {
    this.#addRoute(route);
    this.#report();
  }

  drop(): void {
    if (this.#isUp()) {
      this.#ssid = undefined;
      this.#report();
      void this.#disconnected.emit();
    }
  }

  snapshot(): WifiSnapshot {
    return { ...this.#state(), exchanges: [...this.#exchanges] };
  }

  #isUp(): boolean {
    return this.#ssid !== undefined;
  }

  #state(): WifiState {
    return {
      connected: this.#isUp(),
      ssid: this.#ssid ?? null,
      ip: this.#setup.ip,
      rssi: asI8(this.#setup.rssi),
      routes: [...this.#routes.values()],
    };
  }

  #report(): void {
    this.#emit({ type: "wifi_state", ...this.#state() });
  }

  #addRoute(route: WifiRoute): void {
    this.#routes.set(`${route.method} ${route.url}`, route);
  }

  /** Leaves the current network first. */
  async #connect(ssid: string): Promise<Result<WifiConnection, WifiError>> {
    if (this.#busy) {
      return err("busy");
    }
    this.#busy = true;
    this.drop();
    await Promise.resolve();
    this.#busy = false;
    return this.#join(ssid);
  }

  #join(ssid: string): Result<WifiConnection, WifiError> {
    const { joinError } = this.#setup;
    if (joinError !== undefined) {
      return err(joinError);
    }
    this.#ssid = ssid;
    const connection = { ip: this.hal.ip(), rssi: this.hal.rssi() };
    this.#report();
    void this.#connected.emit();
    return ok(connection);
  }

  async #http(request: HttpRequest): Promise<Result<HttpResponse, WifiError>> {
    const result = await this.#exchange(request);
    const exchange = { request, result };
    this.#exchanges.push({ ...exchange, timestampMs: this.#nowMs() });
    this.#exchanges.splice(0, this.#exchanges.length - EXCHANGE_CAPACITY);
    this.#emit({ type: "wifi_http", ...exchange });
    return result;
  }

  async #exchange(request: HttpRequest): Promise<Result<HttpResponse, WifiError>> {
    if (this.#busy) {
      return err("busy");
    }
    if (!this.#isUp()) {
      return err("disconnected");
    }
    this.#busy = true;
    const reply = await this.#answer(request);
    this.#busy = false;
    return this.#isUp() ? receive(reply, request.maxResponseBytes) : err("disconnected");
  }

  async #answer(request: HttpRequest): Promise<WifiReply> {
    const [route] = [...this.#routes.values()]
      .filter(({ method, url }) => method === request.method && request.url.startsWith(url))
      .toSorted((a, b) => b.url.length - a.url.length);
    if (route !== undefined) {
      return route.reply;
    }
    return this.#setup.allowRealFetch ? fetchReal(request) : "dns_failed";
  }
}
