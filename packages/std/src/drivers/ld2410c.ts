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

const CAPACITY = 48;
const HEADER: readonly u8[] = [0xf4, 0xf3, 0xf2, 0xf1];
/** Of an engineering frame: the farthest moving and stationary gate. */
const GATES: readonly number[] = [17, 18];
const LAST_GATE = 8;

type FrameLayout = readonly (u8 | undefined)[];

/** The bytes that all frames of a type share; those of the report are `undefined`. */
function frameLayout(type: u8, reportSize: number): FrameLayout {
  const report = Array.from({ length: reportSize }, () => undefined);
  const head = [...HEADER, reportSize + 4, 0x00, type, 0xaa];
  return [...head, ...report, 0x55, 0x00, 0xf8, 0xf7, 0xf6, 0xf5];
}

const BASIC = frameLayout(0x02, 9);
/** Adds the farthest gates, the energy of each gate and two inputs behind the target. */
const ENGINEERING = frameLayout(0x01, 31);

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

function isHeader(bytes: Uint8Array): boolean {
  return HEADER.every((byte, index) => byte === bytes[index]);
}

/** Whether a byte fits the ones before it. A header in the report means the frame lost its end. */
function fits(frame: Uint8Array, at: number, layout: FrameLayout): boolean {
  const byte = frame[at] ?? 0;
  const expected = layout[at];
  if (expected !== undefined) {
    return byte === expected;
  }
  if (layout === ENGINEERING && GATES.includes(at)) {
    return byte <= LAST_GATE;
  }
  return !isHeader(frame.subarray(at - 3, at + 1));
}

/** Bytes to take off the front: a whole frame, one that starts no frame, or 0 to wait for more. */
function scan(bytes: Uint8Array): number {
  const layout = bytes[4] === BASIC[4] ? BASIC : ENGINEERING;
  const frame = bytes.subarray(0, layout.length);
  if (!frame.every((_, at) => fits(frame, at, layout))) {
    return 1;
  }
  return frame.length === layout.length ? frame.length : 0;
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

  isEmpty(): boolean {
    return this.#length === 0;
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

/** Lasts from attach to detach. */
class Reception {
  readonly buffer = new FrameBuffer();
  cancelRead: (() => void) | undefined;
}

export class LD2410C implements HalDevice {
  readonly #bus: UartBusRef;
  readonly #config: UartConfig;
  readonly #queue = new DeviceQueue<UartError>("framing");
  #reception = new Reception();

  constructor(bus: UartBusRef, { tx, rx, baud = 256_000 }: LD2410COptions) {
    this.#bus = bus;
    this.#config = { tx, rx, baud };
  }

  attachHal(hal: Hal): void {
    this.detachHal();
    this.#reception = new Reception();
    this.#queue.attach(hal);
    hal.uart.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#queue.detach();
    this.#reception.cancelRead?.();
  }

  /** Waits for a frame. Of several received ones, resolves with the newest. */
  async read(): Promise<Result<Ld2410Reading, UartError>> {
    return this.#queue.run(async (session) => this.#receive(session, this.#reception));
  }

  /** While reads fill the buffer and leave the start of a frame, the HAL holds later bytes. */
  async #receive(
    session: DeviceSession,
    reception: Reception,
  ): Promise<Result<Ld2410Reading, UartError>> {
    const { buffer } = reception;
    let newest: Ld2410Reading | undefined;
    let isDrained = false;
    while (newest === undefined || !isDrained) {
      const received = await this.#fill(session, reception);
      if (!received.ok) {
        buffer.clear();
        return received;
      }
      const isShort = received.value < buffer.free().length;
      newest = buffer.accept(received.value) ?? newest;
      isDrained = isShort || buffer.isEmpty();
    }
    return ok(newest);
  }

  /** An overrun lost bytes behind the received ones; decoding resyncs after the gap. */
  async #fill(session: DeviceSession, reception: Reception): Promise<Result<u32, UartError>> {
    if (!session.attached) {
      return err("framing");
    }
    const detached = new Promise<Result<never, UartError>>((resolve) => {
      reception.cancelRead = () => resolve(err("framing"));
    });
    const read = session.hal.uart.read(this.#bus, reception.buffer.free());
    const received = await Promise.race([read, detached]);
    if (!session.attached) {
      return err("framing");
    }
    return !received.ok && received.error === "overrun" ? ok(0) : received;
  }
}
