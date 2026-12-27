import {
  type EventSource,
  FixedString,
  type Hal,
  type HttpRequest,
  type HttpResponse,
  type Result,
  type UdpHal,
  type WifiAccessPoint,
  type WifiConnection,
  type WifiError,
  type WifiHal,
  type WifiRef,
  type bool,
  type i8,
  createEventSource,
  err,
} from "@0xp/panio/hal";

import type { HalDevice, WifiApOptions, WifiOptions } from "./types.ts";

export type { HttpResponse, WifiAccessPoint, WifiConnection, WifiError } from "@0xp/panio/hal";
export type { WifiApOptions, WifiOptions } from "./types.ts";

function resolveOptions(options: WifiOptions): Required<WifiOptions> {
  const { rxBufferSize = 512, txBufferSize = 256, urlBufferSize = 256 } = options;
  return { rxBufferSize, txBufferSize, urlBufferSize };
}

function fits(text: string, capacity: number): bool {
  return new FixedString(capacity).set(text);
}

export class Wifi implements HalDevice {
  readonly radio: WifiRef;
  readonly connected: EventSource;
  readonly disconnected: EventSource;
  readonly #options: Required<WifiOptions>;
  readonly #connected = createEventSource("wifi.connected");
  readonly #disconnected = createEventSource("wifi.disconnected");
  #hal: WifiHal | undefined;
  #udp: UdpHal | undefined;
  #unsubscribes: readonly (() => void)[] = [];

  constructor(radio: WifiRef, options: WifiOptions = {}) {
    this.radio = radio;
    this.#options = resolveOptions(options);
    this.connected = this.#connected.source;
    this.disconnected = this.#disconnected.source;
  }

  attachHal({ wifi, udp }: Hal): void {
    this.#hal = wifi;
    this.#udp = udp;
    if (wifi !== undefined) {
      this.#unsubscribes = [
        wifi.connected.subscribe(this.#connected.emit),
        wifi.disconnected.subscribe(this.#disconnected.emit),
      ];
    }
  }

  detachHal(): void {
    this.#hal = undefined;
    this.#udp = undefined;
    for (const unsubscribe of this.#unsubscribes) {
      unsubscribe();
    }
    this.#unsubscribes = [];
  }

  /** Leave out the password to join an open network. */
  async connect(ssid: string, password = ""): Promise<Result<WifiConnection, WifiError>> {
    return this.#hal?.connect(ssid, password) ?? err("io_error");
  }

  async disconnect(): Promise<void> {
    await this.#hal?.disconnect();
  }

  setPowerSave(enabled: bool): void {
    this.#hal?.setPowerSave?.(enabled);
  }

  get udp(): UdpHal | undefined {
    return this.#udp;
  }

  isConnected(): bool {
    return this.#hal?.isConnected() ?? false;
  }

  /** In dBm; 0 while disconnected. */
  rssi(): i8 {
    return this.#hal?.rssi() ?? 0;
  }

  /** `"0.0.0.0"` while disconnected. */
  ip(): string {
    return this.#hal?.ip() ?? "0.0.0.0";
  }

  /** Leave out the password to start an open network. */
  async startAp(
    ssid: string,
    password = "",
    { channel }: WifiApOptions = {},
  ): Promise<Result<WifiAccessPoint, WifiError>> {
    return this.#hal?.startAp(ssid, password, channel) ?? err("io_error");
  }

  async stopAp(): Promise<void> {
    await this.#hal?.stopAp();
  }

  isApActive(): bool {
    return this.#hal?.isApActive() ?? false;
  }

  /** `"0.0.0.0"` while the access point is stopped. */
  apIp(): string {
    return this.#hal?.apIp() ?? "0.0.0.0";
  }

  /** Succeeds with any HTTP status. */
  async httpGet(url: string): Promise<Result<HttpResponse, WifiError>> {
    return this.#request({ method: "GET", url, maxResponseBytes: this.#options.rxBufferSize });
  }

  /** Succeeds with any HTTP status. */
  async httpPost(
    url: string,
    body: string,
    contentType = "text/plain",
  ): Promise<Result<HttpResponse, WifiError>> {
    const { rxBufferSize: maxResponseBytes } = this.#options;
    return this.#request({ method: "POST", url, body, contentType, maxResponseBytes });
  }

  async #request(request: HttpRequest): Promise<Result<HttpResponse, WifiError>> {
    const { urlBufferSize, txBufferSize } = this.#options;
    if (!fits(request.url, urlBufferSize) || !fits(request.body ?? "", txBufferSize)) {
      return err("buffer_overflow");
    }
    return this.#hal?.http(request) ?? err("io_error");
  }
}
