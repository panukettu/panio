import {
  type Frequency,
  type Hal,
  type Pin,
  type Result,
  type SpiBusRef,
  type SpiConfig,
  type SpiError,
  type bool,
  type i16,
  type u8,
  asI16,
  createPin,
  err,
  hz,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue, type DeviceSession } from "../bus.ts";
import type { HalDevice } from "../types.ts";

const ROWS = 8;
const COLUMNS = 8;
const MAX_CASCADED = 8;
const MAX_INTENSITY = 15;

const DECODE_MODE = 0x09;
const INTENSITY = 0x0a;
const SCAN_LIMIT = 0x0b;
const SHUTDOWN = 0x0c;
const DISPLAY_TEST = 0x0f;

export interface MAX7219Options {
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly cs: Pin<number, "gpio">;
  /** 10 MHz by default. */
  readonly frequency?: Frequency;
  /** Modules in the chain, 1 to 8; 1 by default. */
  readonly cascaded?: u8;
  /** 0 to 15; 4 by default. */
  readonly intensity?: u8;
}

function requireCascaded(cascaded: number): number {
  if (!Number.isInteger(cascaded) || cascaded < 1 || cascaded > MAX_CASCADED) {
    throw new RangeError(`cascaded must be 1 to ${MAX_CASCADED}, not ${cascaded}`);
  }
  return cascaded;
}

function clampIntensity(level: number): u8 {
  return Math.min(MAX_INTENSITY, Math.max(0, level));
}

/** A chain of 8x8 LED matrices. Module 0, the first one in the chain, is the leftmost. */
export class MAX7219 implements HalDevice {
  readonly #bus: SpiBusRef;
  readonly #config: SpiConfig;
  readonly #cascaded: number;
  /** Eight rows for each module. Bit 7 is the leftmost pixel. */
  readonly #rows: Uint8Array;
  readonly #queue = new DeviceQueue<SpiError>("timeout");
  #intensity: u8;
  #isShutdown = false;

  constructor(bus: SpiBusRef, options: MAX7219Options) {
    const { sck, mosi, cs, frequency = hz(10_000_000), cascaded = 1, intensity = 4 } = options;
    this.#bus = bus;
    this.#config = {
      sck,
      mosi,
      cs: createPin(cs.id, cs.name, ["spi_cs"]),
      frequency,
      mode: 0,
    };
    this.#cascaded = requireCascaded(cascaded);
    this.#rows = new Uint8Array(cascaded * ROWS);
    this.#intensity = clampIntensity(intensity);
  }

  attachHal(hal: Hal): void {
    this.#queue.attach(hal);
    hal.spi.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#queue.detach();
  }

  /** Shows the buffer. The chips keep their registers through a reset of the board. */
  async init(): Promise<Result<void, SpiError>> {
    return this.#queue.run(async (session) => {
      this.#isShutdown = false;
      const configured = await this.#configure(session);
      const flushed = configured.ok ? await this.#sendRows(session) : configured;
      return flushed.ok ? this.#sendPower(session) : flushed;
    });
  }

  /** 0 to 15; higher levels count as 15. */
  async setIntensity(level: u8): Promise<Result<void, SpiError>> {
    return this.#queue.run(async (session) => {
      this.#intensity = clampIntensity(level);
      return this.#sendAll(session, INTENSITY, this.#intensity);
    });
  }

  /** The chips keep the picture while they are shut down. */
  async setShutdown(shutdown: bool): Promise<Result<void, SpiError>> {
    return this.#queue.run(async (session) => {
      this.#isShutdown = shutdown;
      return this.#sendPower(session);
    });
  }

  /** Bit 7 is the leftmost pixel. */
  setRow(moduleIndex: u8, row: u8, bits: u8): void {
    if (row >= 0 && row < ROWS) {
      this.#rows[moduleIndex * ROWS + row] = bits;
    }
  }

  /** Pixels outside the chain are ignored. */
  setPixel(x: i16, y: i16, on: bool): void {
    const column = asI16(x);
    const row = asI16(y);
    if (column < 0 || column >= this.#cascaded * COLUMNS || row < 0 || row >= ROWS) {
      return;
    }
    const index = (column >> 3) * ROWS + row;
    const mask = 0x80 >> (column & 7);
    const bits = this.#rows[index] ?? 0;
    this.#rows[index] = on ? bits | mask : bits & ~mask;
  }

  clear(): void {
    this.#rows.fill(0);
  }

  async flush(): Promise<Result<void, SpiError>> {
    return this.#queue.run(async (session) => this.#sendRows(session));
  }

  async #configure(session: DeviceSession): Promise<Result<void, SpiError>> {
    const registers = [
      [DISPLAY_TEST, 0],
      [SCAN_LIMIT, ROWS - 1],
      [DECODE_MODE, 0],
      [INTENSITY, this.#intensity],
    ] as const;
    for (const [register, value] of registers) {
      const sent = await this.#sendAll(session, register, value);
      if (!sent.ok) {
        return sent;
      }
    }
    return ok(undefined);
  }

  async #sendRows(session: DeviceSession): Promise<Result<void, SpiError>> {
    let sent: Result<void, SpiError> = ok(undefined);
    for (let row = 0; sent.ok && row < ROWS; row += 1) {
      const values = Uint8Array.from(
        { length: this.#cascaded },
        (_, module) => this.#rows[module * ROWS + row] ?? 0,
      );
      sent = await this.#send(session, row + 1, values);
    }
    return sent;
  }

  async #sendPower(session: DeviceSession): Promise<Result<void, SpiError>> {
    return this.#sendAll(session, SHUTDOWN, this.#isShutdown ? 0 : 1);
  }

  async #sendAll(session: DeviceSession, register: u8, value: u8): Promise<Result<void, SpiError>> {
    return this.#send(session, register, new Uint8Array(this.#cascaded).fill(value));
  }

  /** What goes out first moves on to the last module. cs latches it in all of them. */
  async #send(
    { hal, attached }: DeviceSession,
    register: u8,
    values: Uint8Array,
  ): Promise<Result<void, SpiError>> {
    if (!attached) {
      return err("timeout");
    }
    const chain = [...values].toReversed().flatMap((value) => [register, value]);
    hal.spi.configure(this.#bus, this.#config);
    return hal.spi.write(this.#bus, Uint8Array.from(chain));
  }
}
