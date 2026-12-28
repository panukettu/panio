import {
  type BleAddress,
  type BleCentralHal,
  type BleError,
  type BleRef,
  type BleScanResult,
  type Duration,
  type Hal,
  type Result,
  type bool,
  type u16,
  type u32,
  type u8,
  asU32,
  asU8,
  err,
  sec,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export type { BleAddress, BleError, BleScanResult } from "@0xp/panio/hal";

const NO_TIMEOUT = 0xff_ff_ff_ff;

function wholeMs({ us }: Duration): u32 {
  return asU32(Math.ceil(us / 1000));
}

/**
 * GATT client of one peripheral. UUIDs have 16 or 128 bits: `"180f"`, or 32 digits with or without
 * dashes. One the peripheral does not have fails with `invalid_uuid`, like a malformed one.
 *
 * One operation runs at a time and others fail with `busy`. Only a `subscribe` that waits for its
 * notification lets other tasks read and write.
 */
export class BleCentral implements HalDevice {
  readonly radio: BleRef;
  #hal: BleCentralHal | undefined;

  constructor(radio: BleRef) {
    this.radio = radio;
  }

  attachHal({ bleCentral }: Hal): void {
    this.detachHal();
    this.#hal = bleCentral;
  }

  detachHal(): void {
    this.#hal?.disconnect();
    this.#hal = undefined;
  }

  /** Always takes the whole duration. Every device is listed once, at most `maxResults` of them. */
  async scan(
    duration: Duration = sec(5),
    maxResults: u8 = 16,
  ): Promise<Result<readonly BleScanResult[], BleError>> {
    return this.#hal?.scan(wholeMs(duration), asU8(maxResults)) ?? err("init_failed");
  }

  /** Takes `addr` and `addrType` from a scan result. Type 0 is a public address, 1 a random one. */
  async connect(
    addr: BleAddress,
    addrType: u8 = 0,
    timeout: Duration = sec(10),
  ): Promise<Result<void, BleError>> {
    return this.#hal?.connect(addr, addrType, wholeMs(timeout)) ?? err("init_failed");
  }

  disconnect(): void {
    this.#hal?.disconnect();
  }

  isConnected(): bool {
    return this.#hal?.isConnected() ?? false;
  }

  /** Returns the length of the value. `buffer_overflow` leaves what fits in `buf`. */
  async read(
    serviceUuid: string,
    charUuid: string,
    buf: Uint8Array,
  ): Promise<Result<u16, BleError>> {
    return this.#hal?.gattRead(serviceUuid, charUuid, buf) ?? err("init_failed");
  }

  /** Without a response, success only means that the data was sent. */
  async write(
    serviceUuid: string,
    charUuid: string,
    data: Uint8Array,
    withResponse: bool = true,
  ): Promise<Result<void, BleError>> {
    return this.#hal?.gattWrite(serviceUuid, charUuid, data, withResponse) ?? err("init_failed");
  }

  /**
   * Waits for the next notification and returns its length. A timeout fails with `io_error`; without
   * one it waits indefinitely. Notifications that arrive between two calls are lost.
   */
  async subscribe(
    serviceUuid: string,
    charUuid: string,
    buf: Uint8Array,
    timeout?: Duration,
  ): Promise<Result<u16, BleError>> {
    const timeoutMs = timeout === undefined ? NO_TIMEOUT : wholeMs(timeout);
    return this.#hal?.gattSubscribe(serviceUuid, charUuid, buf, timeoutMs) ?? err("init_failed");
  }
}
