import {
  type HttpRequest,
  type HttpResponse,
  type Result,
  type WifiAccessPoint,
  type WifiConnection,
  type WifiError,
  type WifiHal,
  asI8,
  asU16,
  asU8,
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
const AP_IP = "192.168.4.1";
const DEFAULTS: WifiSetup = {
  ip: "192.168.4.2",
  rssi: -48,
  joinError: undefined,
  allowRealFetch: false,
};

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function isWithin(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

/** The limits of `panio_hal_wifi_start_ap_async`, where channel 0 stands for the default. */
function isValidAp(ssid: string, password: string, channel: number): boolean {
  const isPasswordValid = password === "" || isWithin(byteLength(password), 8, 63);
  return (
    isPasswordValid &&
    isWithin(byteLength(ssid), 1, 32) &&
    Number.isInteger(channel) &&
    isWithin(channel, 0, 13)
  );
}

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
  const length = byteLength(reply.body);
  return length > maxResponseBytes
    ? err("buffer_overflow")
    : ok({ status: asU16(reply.status), body: reply.body, length });
}

/** Station and access point in one. A lost link stays down until the app joins again. */
export class VirtualWifi {
  readonly hal: Required<WifiHal>;
  readonly #emit: EmitEvent;
  readonly #nowMs: () => number;
  readonly #supportsTls: boolean;
  readonly #routes = new Map<string, WifiRoute>();
  readonly #exchanges: WifiExchange[] = [];
  readonly #connected = createEventSource("wifi.connected");
  readonly #disconnected = createEventSource("wifi.disconnected");
  #setup: WifiSetup;
  #powerSave: boolean | undefined;
  /** Set while the link is up. */
  #ssid: string | undefined;
  /** Set while the access point is active. */
  #ap: WifiAccessPoint | undefined;
  /** A join, access point start or request is running. */
  #busy = false;

  constructor(
    emit: EmitEvent,
    nowMs: () => number,
    options: VirtualWifiOptions = {},
    supportsTls = true,
  ) {
    const { routes = [], ...setup } = options;
    this.#emit = emit;
    this.#nowMs = nowMs;
    this.#supportsTls = supportsTls;
    this.#setup = { ...DEFAULTS, ...setup };
    for (const route of routes) {
      this.#addRoute(route);
    }
    this.hal = {
      connect: async (ssid) => this.#connect(ssid),
      disconnect: async () => this.drop(),
      setPowerSave: (enabled) => this.#setPowerSave(enabled),
      isConnected: () => this.#isUp(),
      rssi: () => (this.#isUp() ? asI8(this.#setup.rssi) : 0),
      ip: () => (this.#isUp() ? this.#setup.ip : "0.0.0.0"),
      http: async (request) => this.#http(request),
      startAp: async (ssid, password = "", channel = 0) => this.#startAp(ssid, password, channel),
      stopAp: async () => this.#stopAp(),
      isApActive: () => this.#ap !== undefined,
      apIp: () => this.#ap?.ip ?? "0.0.0.0",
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
    const snapshot = { ...this.#state(), exchanges: [...this.#exchanges] };
    // Serialize the power policy only once the application has selected one.
    if (this.#powerSave === undefined) {
      Object.defineProperty(snapshot, "powerSave", { enumerable: false });
    }
    return snapshot;
  }

  #setPowerSave(enabled: boolean): void {
    this.#powerSave = enabled;
    this.#report();
  }

  #isUp(): boolean {
    return this.#ssid !== undefined;
  }

  #state(): WifiState {
    return {
      connected: this.#isUp(),
      powerSave: this.#powerSave ?? true,
      ssid: this.#ssid ?? null,
      ip: this.#setup.ip,
      rssi: asI8(this.#setup.rssi),
      routes: [...this.#routes.values()],
      ...(this.#ap && { ap: this.#ap }),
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

  /** Replaces a running access point. */
  async #startAp(
    ssid: string,
    password: string,
    channel: number,
  ): Promise<Result<WifiAccessPoint, WifiError>> {
    if (this.#busy) {
      return err("busy");
    }
    if (!isValidAp(ssid, password, channel)) {
      return err("io_error");
    }
    this.#busy = true;
    await Promise.resolve();
    this.#busy = false;
    const ap = { ssid, ip: AP_IP, channel: asU8(channel === 0 ? 1 : channel) };
    this.#ap = ap;
    this.#report();
    return ok(ap);
  }

  #stopAp(): void {
    if (this.#ap !== undefined) {
      this.#ap = undefined;
      this.#report();
    }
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
    if (!this.#supportsTls && /^https:\/\//iu.test(request.url)) {
      return err("tls_unsupported");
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
