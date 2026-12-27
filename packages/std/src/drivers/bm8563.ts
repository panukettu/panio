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
import { fromBcd, isDate, isTimeOfDay, toBcd, weekday } from "./ds1307.ts";

const TIME = 0x02;
const VOLTAGE_LOW = 0x80;
/** Stands for the years 1900 to 1999. */
const CENTURY = 0x80;

export type BM8563Options = I2cDeviceOptions;

export interface Bm8563Time {
  /** 1900 to 2099. */
  readonly year: u16;
  readonly month: u8;
  readonly day: u8;
  readonly hour: u8;
  readonly minute: u8;
  readonly second: u8;
}

export interface Bm8563Reading extends Bm8563Time {
  /** Sunday is 0. */
  readonly dayOfWeek: u8;
  /** The clock lost its power since `set`, so the time may be wrong. */
  readonly voltageLow: bool;
}

function decode(registers: Bytes<7>): Bm8563Reading {
  const month = registers.get(5);
  return {
    year: ((month & CENTURY) === 0 ? 2000 : 1900) + fromBcd(registers.get(6)),
    month: fromBcd(month & 0x1f),
    day: fromBcd(registers.get(3) & 0x3f),
    dayOfWeek: registers.get(4) & 0x07,
    hour: fromBcd(registers.get(2) & 0x3f),
    minute: fromBcd(registers.get(1) & 0x7f),
    second: fromBcd(registers.get(0) & 0x7f),
    voltageLow: (registers.get(0) & VOLTAGE_LOW) !== 0,
  };
}

function encode({ year, month, day, hour, minute, second }: Bm8563Time): Uint8Array {
  return Uint8Array.of(
    TIME,
    toBcd(second),
    toBcd(minute),
    toBcd(hour),
    toBcd(day),
    weekday(year, month, day),
    toBcd(month) | (year < 2000 ? CENTURY : 0),
    toBcd(year % 100),
  );
}

/** Also drives the PCF8563. */
export class BM8563 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #queue = new DeviceQueue<I2cError>("bus_error");

  constructor(bus: I2cBusRef, options: BM8563Options) {
    const { sda, scl, address = 0x51, frequency = hz(400_000) } = options;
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

  /** Lets the clock run, outside its test modes and without interrupts. */
  async init(): Promise<Result<void, I2cError>> {
    return this.#write(Uint8Array.of(0, 0, 0));
  }

  async read(): Promise<Result<Bm8563Reading, I2cError>> {
    return this.#queue.run(async ({ hal: { i2c } }) => {
      const registers = new Bytes(7);
      const command = Uint8Array.of(TIME);
      const result = await i2c.writeRead(this.#bus, this.#address, command, registers.raw());
      return result.ok ? ok(decode(registers)) : result;
    });
  }

  /** Also clears `voltageLow`. */
  async set(time: Bm8563Time): Promise<Result<void, I2cError | "invalid_time">> {
    const { year, month, day, hour, minute, second } = time;
    if (!isDate(1900, year, month, day) || !isTimeOfDay(hour, minute, second)) {
      return err("invalid_time");
    }
    return this.#write(encode(time));
  }

  async #write(data: Uint8Array): Promise<Result<void, I2cError>> {
    return this.#queue.run(async ({ hal: { i2c } }) => i2c.write(this.#bus, this.#address, data));
  }
}
