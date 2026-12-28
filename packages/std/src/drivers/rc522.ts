import {
  type Frequency,
  type Hal,
  type Pin,
  type Result,
  type SpiBusRef,
  type SpiConfig,
  type SpiError,
  type bool,
  type u8,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue, type DeviceSession } from "../bus.ts";
import type { HalDevice } from "../types.ts";
import { requireFrequency } from "./ili9341.ts";

export interface RC522Options {
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly miso: Pin<number, "spi_miso">;
  readonly cs: Pin<number, "spi_cs">;
  readonly rst?: Pin<number, "gpio">;
  /** 4 MHz by default. */
  readonly frequency?: Frequency;
}

/** All zero without a card. */
export interface Rc522Card {
  readonly present: bool;
  /** 4, or 3 for a card with a longer UID, of which `uid0` to `uid2` are the first bytes. */
  readonly uidLen: u8;
  readonly uid0: u8;
  readonly uid1: u8;
  readonly uid2: u8;
  readonly uid3: u8;
}

/** The chip answers `sensor_error` when it is overheated, which switches its antenna off. */
export type Rc522Error = SpiError | "sensor_error";

const NO_CARD: Rc522Card = { present: false, uidLen: 0, uid0: 0, uid1: 0, uid2: 0, uid3: 0 };

const COMMAND = 0x01;
const IRQS = 0x04;
const ERRORS = 0x06;
const FIFO = 0x09;
const FIFO_LEVEL = 0x0a;
const CONTROL = 0x0c;
const BIT_FRAMING = 0x0d;
const ANTENNA = 0x14;
const VERSION = 0x37;

const POWER_DOWN = 0x10;
const RECEIVED_OR_IDLE = 0x30;
const TIMER = 0x01;
/** A FIFO write at the wrong time or overheated. */
const CHIP_ERRORS = 0xc0;
/** Overflow, collision, parity or protocol. */
const ANSWER_ERRORS = 0x1b;
/** How many bits of the last byte are valid; 0 stands for all. */
const LAST_BITS = 0x07;
/** One per ms. The chip's own timer ends an exchange after 15 ms. */
const MAX_POLLS = 30;
const CASCADE_TAG = 0x88;

interface RegisterWrite {
  readonly register: u8;
  readonly value: u8;
}

const SETUP: readonly RegisterWrite[] = [
  { register: 0x2a, value: 0x8d }, // the timer starts after each transmission
  { register: 0x2b, value: 0x3e }, // and ticks at 2 kHz
  { register: 0x2c, value: 0 }, // for 15 ms
  { register: 0x2d, value: 30 },
  { register: 0x15, value: 0x40 }, // 100 % ASK
  { register: 0x11, value: 0x3d }, // CRC preset 0x6363
];

interface Exchange {
  readonly writes: readonly RegisterWrite[];
  /** Bytes of a complete answer. */
  readonly answer: number;
}

/** `bits` of the last byte are sent; 0 stands for all. */
function transceive(bits: u8, ...data: readonly u8[]): readonly RegisterWrite[] {
  return [
    { register: COMMAND, value: 0x00 },
    { register: IRQS, value: 0x7f },
    { register: FIFO_LEVEL, value: 0x80 },
    ...data.map((value) => ({ register: FIFO, value })),
    { register: BIT_FRAMING, value: bits },
    { register: COMMAND, value: 0x0c },
    { register: BIT_FRAMING, value: 0x80 | bits },
  ];
}

const REQUEST: Exchange = { writes: transceive(7, 0x26), answer: 2 };
const ANTICOLLISION: Exchange = { writes: transceive(0, 0x93, 0x20), answer: 5 };
const STATUS: readonly u8[] = [ERRORS, FIFO_LEVEL, CONTROL];
const UID: readonly u8[] = [FIFO, FIFO, FIFO, FIFO, FIFO];

/** A cascade tag stands before the first three bytes of a longer UID. */
function parseCard([a = 0, b = 0, c = 0, d = 0, check = 0]: Uint8Array): Rc522Card {
  if ((a ^ b ^ c ^ d) !== check) {
    return NO_CARD;
  }
  return a === CASCADE_TAG
    ? { present: true, uidLen: 3, uid0: b, uid1: c, uid2: d, uid3: 0 }
    : { present: true, uidLen: 4, uid0: a, uid1: b, uid2: c, uid3: d };
}

/** Whether `STATUS` tells of `length` complete bytes. */
function judge(
  [errors = 0, level = 0, control = 0]: Uint8Array,
  length: number,
): Result<bool, "sensor_error"> {
  if ((errors & CHIP_ERRORS) !== 0) {
    return err("sensor_error");
  }
  const isWhole = level === length && (control & LAST_BITS) === 0;
  return ok(isWhole && (errors & ANSWER_ERRORS) === 0);
}

/** 13.56 MHz reader for ISO 14443 A cards. */
export class RC522 implements HalDevice {
  readonly #bus: SpiBusRef;
  readonly #config: SpiConfig;
  readonly #rst: Pin<number, "gpio"> | undefined;
  readonly #queue = new DeviceQueue<SpiError>("timeout");

  constructor(bus: SpiBusRef, options: RC522Options) {
    const { sck, mosi, miso, cs, rst, frequency = hz(4_000_000) } = options;
    requireFrequency(frequency);
    this.#bus = bus;
    this.#config = { sck, mosi, miso, cs, frequency, mode: 0 };
    this.#rst = rst;
  }

  attachHal(hal: Hal): void {
    this.#queue.attach(hal);
    hal.spi.configure(this.#bus, this.#config);
    if (this.#rst !== undefined) {
      hal.gpio.configure(this.#rst, "output");
    }
  }

  detachHal(): void {
    this.#queue.detach();
  }

  /** Fails with `timeout` when no chip answers. */
  async init(): Promise<Result<void, SpiError>> {
    return this.#queue.run(async (session) => {
      await this.#hardwareReset(session);
      const awake = await this.#softReset(session);
      if (!awake.ok) {
        return awake;
      }
      const configured = await this.#writeAll(session, SETUP);
      if (!configured.ok) {
        return configured;
      }
      const antenna = await this.#read(session, ANTENNA);
      return antenna.ok ? this.#write(session, ANTENNA, antenna.value | 0x03) : antenna;
    });
  }

  /** With several cards at the reader, it finds none. */
  async readUid(): Promise<Result<Rc522Card, Rc522Error>> {
    return this.#queue.run(async (session) => {
      const found = await this.#request(session);
      if (!found.ok || !found.value) {
        return found.ok ? ok(NO_CARD) : found;
      }
      const answered = await this.#exchange(session, ANTICOLLISION);
      if (!answered.ok || !answered.value) {
        return answered.ok ? ok(NO_CARD) : answered;
      }
      const uid = await this.#readAll(session, UID);
      return uid.ok ? ok(parseCard(uid.value)) : uid;
    });
  }

  async #hardwareReset(session: DeviceSession): Promise<void> {
    if (this.#rst === undefined) {
      return;
    }
    const { gpio, clock } = session.hal;
    gpio.write(this.#rst, false);
    await clock.sleep(ms(10));
    if (!session.attached) {
      return;
    }
    gpio.write(this.#rst, true);
    await clock.sleep(ms(50));
  }

  /**
   * PowerDown is set until the oscillator runs, and stays set while MISO is stuck high. No version
   * is 0: MISO is stuck low.
   */
  async #softReset(session: DeviceSession): Promise<Result<void, SpiError>> {
    const reset = await this.#write(session, COMMAND, 0x0f);
    if (!reset.ok) {
      return reset;
    }
    await session.hal.clock.sleep(ms(50));
    const read = await this.#readAll(session, [COMMAND, VERSION]);
    if (!read.ok) {
      return read;
    }
    const [status = 0, version = 0] = read.value;
    const isAwake = (status & POWER_DOWN) === 0 && version !== 0 && version !== 0xff;
    return isAwake ? ok(undefined) : err("timeout");
  }

  /** A card that an earlier read left waiting ignores the first request and answers the second. */
  async #request(session: DeviceSession): Promise<Result<bool, Rc522Error>> {
    const first = await this.#exchange(session, REQUEST);
    return first.ok && !first.value ? this.#exchange(session, REQUEST) : first;
  }

  /** Whether a card has answered completely and without errors. */
  async #exchange(
    session: DeviceSession,
    { writes, answer }: Exchange,
  ): Promise<Result<bool, Rc522Error>> {
    const sent = await this.#writeAll(session, writes);
    if (!sent.ok) {
      return sent;
    }
    const irqs = await this.#awaitIrqs(session);
    if (!irqs.ok || (irqs.value & RECEIVED_OR_IDLE) === 0) {
      return irqs.ok ? ok(false) : irqs;
    }
    const status = await this.#readAll(session, STATUS);
    return status.ok ? judge(status.value, answer) : status;
  }

  async #awaitIrqs(session: DeviceSession): Promise<Result<u8, SpiError>> {
    for (let poll = 0; poll < MAX_POLLS; poll += 1) {
      await session.hal.clock.sleep(ms(1));
      const irqs = await this.#read(session, IRQS);
      if (!irqs.ok || (irqs.value & (RECEIVED_OR_IDLE | TIMER)) !== 0) {
        return irqs;
      }
    }
    return err("timeout");
  }

  async #writeAll(
    session: DeviceSession,
    writes: readonly RegisterWrite[],
  ): Promise<Result<void, SpiError>> {
    for (const { register, value } of writes) {
      const written = await this.#write(session, register, value);
      if (!written.ok) {
        return written;
      }
    }
    return ok(undefined);
  }

  async #write(session: DeviceSession, register: u8, value: u8): Promise<Result<void, SpiError>> {
    const sent = Uint8Array.of((register << 1) & 0x7e, value);
    const written = await this.#transfer(session, sent);
    return written.ok ? ok(undefined) : written;
  }

  async #read(session: DeviceSession, register: u8): Promise<Result<u8, SpiError>> {
    const read = await this.#readAll(session, [register]);
    return read.ok ? ok(read.value[0] ?? 0) : read;
  }

  /** Each byte answers the address sent before it. */
  async #readAll(
    session: DeviceSession,
    registers: readonly u8[],
  ): Promise<Result<Uint8Array, SpiError>> {
    const addresses = registers.map((register) => ((register << 1) & 0x7e) | 0x80);
    const sent = Uint8Array.of(...addresses, 0);
    const read = await this.#transfer(session, sent);
    return read.ok ? ok(read.value.subarray(1)) : read;
  }

  /** Other devices may have configured the bus since the last transfer. */
  async #transfer(
    { hal, attached }: DeviceSession,
    sent: Uint8Array,
  ): Promise<Result<Uint8Array, SpiError>> {
    if (!attached) {
      return err("timeout");
    }
    const received = new Uint8Array(sent.length);
    hal.spi.configure(this.#bus, this.#config);
    const result = await hal.spi.transfer(this.#bus, sent, received);
    return result.ok ? ok(received) : result;
  }
}
