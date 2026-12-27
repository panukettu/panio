import {
  type Hal,
  type Pin,
  type Result,
  type UartBusRef,
  type UartConfig,
  type UartError,
  type u16,
  type u32,
  type u8,
  err,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue, type DeviceSession } from "../bus.ts";
import type { HalDevice } from "../types.ts";

/**
 * F4 F3 F2 F1, payload length, payload, F8 F7 F6 F5. The payload is a type, AA, the target,
 * engineering data, 55 00.
 */
const HEAD = 6;
const WRAP = 10;
const MIN_PAYLOAD = 13;
const CAPACITY = 48;

export interface LD2410COptions {
  readonly tx: Pin<number, "uart_tx">;
  readonly rx: Pin<number, "uart_rx">;
  /** 256000 by default. */
  readonly baud?: u32;
}

export interface Ld2410Reading {
  /** 0: none, 1: moving, 2: stationary, 3: both. */
  readonly targetState: u8;
  readonly movingDistanceCm: u16;
  /** 0 to 100, like `stationaryEnergy`. */
  readonly movingEnergy: u8;
  readonly stationaryDistanceCm: u16;
  readonly stationaryEnergy: u8;
  readonly detectionDistanceCm: u16;
}

function countsDown(bytes: Uint8Array, first: u8): boolean {
  return bytes.every((byte, index) => byte === first - index);
}

function isClosed(frame: Uint8Array): boolean {
  const isTyped = (frame[6] === 0x01 || frame[6] === 0x02) && frame[7] === 0xaa;
  const hasTail = frame.at(-6) === 0x55 && frame.at(-5) === 0x00;
  return isTyped && hasTail && countsDown(frame.subarray(-4), 0xf8);
}

/** Bytes to take off the front: a whole frame, one that starts no frame, or 0 to wait for more. */
function scan(bytes: Uint8Array): number {
  if (!countsDown(bytes.subarray(0, 4), 0xf4)) {
    return 1;
  }
  if (bytes.length < HEAD) {
    return 0;
  }
  const payload = new DataView(bytes.buffer, bytes.byteOffset).getUint16(4, true);
  if (payload < MIN_PAYLOAD || payload > CAPACITY - WRAP) {
    return 1;
  }
  const size = payload + WRAP;
  if (bytes.length < size) {
    return 0;
  }
  return isClosed(bytes.subarray(0, size)) ? size : 1;
}

function decode(frame: Uint8Array): Ld2410Reading {
  const target = new DataView(frame.buffer, frame.byteOffset + 8);
  return {
    targetState: target.getUint8(0),
    movingDistanceCm: target.getUint16(1, true),
    movingEnergy: target.getUint8(3),
    stationaryDistanceCm: target.getUint16(4, true),
    stationaryEnergy: target.getUint8(6),
    detectionDistanceCm: target.getUint16(7, true),
  };
}

/** Holds received bytes until they make a frame. */
class FrameBuffer {
  readonly #bytes = new Uint8Array(CAPACITY);
  #length = 0;

  free(): Uint8Array {
    return this.#bytes.subarray(this.#length);
  }

  clear(): void {
    this.#length = 0;
  }

  /** Takes in the bytes stored in `free()` and returns the newest whole frame. */
  accept(count: number): Ld2410Reading | undefined {
    this.#length += count;
    let newest: Ld2410Reading | undefined;
    let start = 0;
    let size = scan(this.#bytes.subarray(0, this.#length));
    while (size !== 0) {
      newest = size === 1 ? newest : decode(this.#bytes.subarray(start));
      start += size;
      size = scan(this.#bytes.subarray(start, this.#length));
    }
    this.#bytes.copyWithin(0, start, this.#length);
    this.#length -= start;
    return newest;
  }
}

export class LD2410C implements HalDevice {
  readonly #bus: UartBusRef;
  readonly #config: UartConfig;
  readonly #queue = new DeviceQueue<UartError>("framing");
  #buffer = new FrameBuffer();
  #cancelRead: (() => void) | undefined;

  constructor(bus: UartBusRef, { tx, rx, baud = 256_000 }: LD2410COptions) {
    this.#bus = bus;
    this.#config = { tx, rx, baud };
  }

  attachHal(hal: Hal): void {
    this.detachHal();
    this.#buffer = new FrameBuffer();
    this.#queue.attach(hal);
    hal.uart.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#queue.detach();
    this.#cancelRead?.();
  }

  /** Waits for a frame. Of several received ones, resolves with the newest. */
  async read(): Promise<Result<Ld2410Reading, UartError>> {
    return this.#queue.run(async (session) => this.#receive(session, this.#buffer));
  }

  /** While reads fill the buffer, the HAL holds later bytes. */
  async #receive(
    session: DeviceSession,
    buffer: FrameBuffer,
  ): Promise<Result<Ld2410Reading, UartError>> {
    let newest: Ld2410Reading | undefined;
    let isDrained = false;
    while (newest === undefined || !isDrained) {
      const received = await this.#fill(session, buffer.free());
      if (!received.ok) {
        buffer.clear();
        return received;
      }
      isDrained = received.value < buffer.free().length;
      newest = buffer.accept(received.value) ?? newest;
    }
    return ok(newest);
  }

  /** An overrun lost bytes behind the received ones; decoding resyncs after the gap. */
  async #fill({ hal }: DeviceSession, into: Uint8Array): Promise<Result<u32, UartError>> {
    const detached = new Promise<Result<never, UartError>>((resolve) => {
      this.#cancelRead = () => resolve(err("framing"));
    });
    const received = await Promise.race([hal.uart.read(this.#bus, into), detached]);
    return !received.ok && received.error === "overrun" ? ok(0) : received;
  }
}
