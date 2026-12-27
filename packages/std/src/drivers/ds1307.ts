import {
  Bytes,
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type bool,
  type u16,
  type u8,
  err,
  hz,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue } from "../bus.ts";
import type { HalDevice, I2cDeviceOptions } from "../types.ts";
import type { Ds3231Time } from "./ds3231.ts";

const RAM = 0x08;
const RAM_SIZE = 56;
const HALT = 0x80;

/** The chip takes up to 100 kHz, which is the default. */
export type DS1307Options = I2cDeviceOptions;

export type Ds1307Time = Ds3231Time;

export interface Ds1307Reading extends Ds1307Time {
  /** The clock stands still until `set`, as it does after the first power-up. */
  readonly halted: bool;
}

// Shared with BM8563, not part of the app API.

export function fromBcd(value: u8): u8 {
  return (value >> 4) * 10 + (value & 0x0f);
}

export function toBcd(value: u8): u8 {
  return (Math.floor(value / 10) << 4) | (value % 10);
}

function inRange(value: number, min: number, max: number): bool {
  return Number.isInteger(value) && value >= min && value <= max;
}

/** Day 0 of the next month is the last one of this month. */
function daysInMonth(year: u16, month: u8): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Of the years `firstYear` to 2099. */
export function isDate(firstYear: u16, year: u16, month: u8, day: u8): bool {
  return (
    inRange(year, firstYear, 2099) &&
    inRange(month, 1, 12) &&
    inRange(day, 1, daysInMonth(year, month))
  );
}

/** Sunday is 0. */
export function weekday(year: u16, month: u8, day: u8): u8 {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

export function isTimeOfDay(hours: u8, minutes: u8, seconds: u8): bool {
  return inRange(hours, 0, 23) && inRange(minutes, 0, 59) && inRange(seconds, 0, 59);
}

function hours24(value: u8): u8 {
  if ((value & 0x40) === 0) {
    return fromBcd(value & 0x3f);
  }
  return (fromBcd(value & 0x1f) % 12) + ((value & 0x20) === 0 ? 0 : 12);
}

function decode(registers: Bytes<7>): Ds1307Reading {
  return {
    year: 2000 + fromBcd(registers.get(6)),
    month: fromBcd(registers.get(5) & 0x1f),
    day: fromBcd(registers.get(4) & 0x3f),
    hours: hours24(registers.get(2)),
    minutes: fromBcd(registers.get(1) & 0x7f),
    seconds: fromBcd(registers.get(0) & 0x7f),
    halted: (registers.get(0) & HALT) !== 0,
  };
}

/** Starts the oscillator and turns the square wave off. */
function encode({ year, month, day, hours, minutes, seconds }: Ds1307Time): Uint8Array {
  return Uint8Array.of(
    0,
    toBcd(seconds),
    toBcd(minutes),
    toBcd(hours),
    weekday(year, month, day) + 1,
    toBcd(day),
    toBcd(month),
    toBcd(year % 100),
    0,
  );
}

export class DS1307 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #queue = new DeviceQueue<I2cError>("bus_error");

  constructor(bus: I2cBusRef, options: DS1307Options) {
    const { sda, scl, address = 0x68, frequency = hz(100_000) } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
  }

  attachHal(hal: Hal): void {
    this.#queue.attach(hal);
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#queue.detach();
  }

  async read(): Promise<Result<Ds1307Reading, I2cError>> {
    const registers = new Bytes(7);
    const result = await this.#read(0, registers.raw());
    return result.ok ? ok(decode(registers)) : result;
  }

  /** Takes the years 2000 to 2099. */
  async set(time: Ds1307Time): Promise<Result<void, I2cError | "invalid_time">> {
    const { year, month, day, hours, minutes, seconds } = time;
    if (!isDate(2000, year, month, day) || !isTimeOfDay(hours, minutes, seconds)) {
      return err("invalid_time");
    }
    return this.#write(encode(time));
  }

  /** Fills `into` from the 56 bytes that the backup battery keeps, starting at `offset`. */
  async readRam(offset: u8, into: u8[]): Promise<Result<void, I2cError | "invalid_address">> {
    if (!inRange(offset, 0, RAM_SIZE - into.length)) {
      return err("invalid_address");
    }
    if (into.length === 0) {
      return ok(undefined);
    }
    const received = new Uint8Array(into.length);
    const result = await this.#read(RAM + offset, received);
    for (const [index, byte] of result.ok ? received.entries() : []) {
      into[index] = byte;
    }
    return result;
  }

  async writeRam(
    offset: u8,
    data: readonly u8[],
  ): Promise<Result<void, I2cError | "invalid_address">> {
    if (!inRange(offset, 0, RAM_SIZE - data.length)) {
      return err("invalid_address");
    }
    return data.length === 0 ? ok(undefined) : this.#write(Uint8Array.of(RAM + offset, ...data));
  }

  async #read(register: u8, into: Uint8Array): Promise<Result<void, I2cError>> {
    return this.#queue.run(async ({ hal: { i2c } }) =>
      i2c.writeRead(this.#bus, this.#address, Uint8Array.of(register), into),
    );
  }

  async #write(data: Uint8Array): Promise<Result<void, I2cError>> {
    return this.#queue.run(async ({ hal: { i2c } }) => i2c.write(this.#bus, this.#address, data));
  }
}
