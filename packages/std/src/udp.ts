import {
  type Duration,
  type Hal,
  type Result,
  type UdpConfig,
  type UdpError,
  type UdpHal,
  type UdpPacket,
  type UdpSocketHal,
  type WifiRef,
  type bool,
  type u16,
  type u8,
  err,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";
import type { Wifi } from "./wifi.ts";

export type { UdpError, UdpPacket } from "@0xp/panio/hal";
export type UdpSocketOptions = Partial<UdpConfig>;

function checkRange(field: keyof UdpConfig, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${field} must be an integer from ${min} to ${max}`);
  }
}

export class UdpSocket implements HalDevice {
  readonly radio: WifiRef;
  readonly #wifi: Wifi | undefined;
  readonly #config: UdpConfig;
  #hal: UdpHal | undefined;
  #socket: UdpSocketHal | undefined;

  constructor(wifi: Wifi | WifiRef, options: UdpSocketOptions = {}) {
    const { port = 0, maxPacketSize = 512, queueDepth = 4 } = options;
    checkRange("port", port, 0, 65_535);
    checkRange("maxPacketSize", maxPacketSize, 1, 1472);
    checkRange("queueDepth", queueDepth, 1, 8);
    this.radio = "radio" in wifi ? wifi.radio : wifi;
    this.#wifi = "radio" in wifi ? wifi : undefined;
    this.#config = { port, maxPacketSize, queueDepth };
  }

  attachHal({ udp }: Hal): void {
    this.close();
    this.#hal = udp;
  }

  detachHal(): void {
    this.close();
    this.#hal = undefined;
  }

  /** Port zero asks the stack to choose a free port. */
  bind(): Result<u16, UdpError> {
    if (this.isOpen()) {
      return err("busy");
    }
    const hal = this.#hal ?? this.#wifi?.udp;
    if (!hal) {
      return err("io_error");
    }
    const result = hal.bind(this.#config);
    if (!result.ok) {
      return result;
    }
    this.#socket = result.value;
    return ok(result.value.port);
  }

  close(): void {
    this.#socket?.close();
    this.#socket = undefined;
  }

  isOpen(): bool {
    return this.port() !== 0;
  }

  port(): u16 {
    return this.#socket?.port ?? 0;
  }

  async send(ip: string, port: u16, data: readonly u8[]): Promise<Result<void, UdpError>> {
    return this.#socket?.send(ip, port, data) ?? err("closed");
  }

  /** Zero polls, omission waits indefinitely. Overflow consumes the packet and copies what fits. */
  async recv(into: u8[], timeout?: Duration): Promise<Result<UdpPacket, UdpError>> {
    return this.#socket?.recv(into, timeout) ?? err("closed");
  }
}
