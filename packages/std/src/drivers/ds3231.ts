import {
  Bytes,
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type u8,
  type u16,
  err,
  hz,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice, I2cDeviceOptions } from "../types.ts";

export type DS3231Options = I2cDeviceOptions;

export interface Ds3231Time {
  readonly year: u16;
  readonly month: u8;
  readonly day: u8;
  readonly hours: u8;
  readonly minutes: u8;
  readonly seconds: u8;
}

const STATUS = 0x0f;
const OSF = 0x80;
const ALARM_FLAGS = 0x03;

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function inRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

function validTime({ year, month, day, hours, minutes, seconds }: Ds3231Time): boolean {
  return (
    inRange(year, 2000, 2199) &&
    inRange(month, 1, 12) &&
    inRange(day, 1, daysInMonth(year, month)) &&
    inRange(hours, 0, 23) &&
    inRange(minutes, 0, 59) &&
    inRange(seconds, 0, 59)
  );
}

function fromBcd(value: number): number {
  return (value >> 4) * 10 + (value & 0x0f);
}

function bcd(value: number): number {
  return (Math.floor(value / 10) << 4) | (value % 10);
}

function hours24(value: number): u8 {
  if ((value & 0x40) === 0) {
    return fromBcd(value & 0x3f);
  }
  return (fromBcd(value & 0x1f) % 12) + ((value & 0x20) === 0 ? 0 : 12);
}

function decode(data: Bytes<7>): Ds3231Time {
  const month = data.get(5);
  return {
    year: ((month & 0x80) === 0 ? 2000 : 2100) + fromBcd(data.get(6)),
    month: fromBcd(month & 0x1f),
    day: fromBcd(data.get(4) & 0x3f),
    hours: hours24(data.get(2)),
    minutes: fromBcd(data.get(1) & 0x7f),
    seconds: fromBcd(data.get(0) & 0x7f),
  };
}

// Gregorian weekday, Sunday = 1.
function weekday(year: number, month: number, day: number): u8 {
  const y = month < 3 ? year - 1 : year;
  const offset = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4][month - 1] ?? 0;
  return (
    ((y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) + offset + day) % 7) + 1
  );
}

function encode({ year, month, day, hours, minutes, seconds }: Ds3231Time): Uint8Array {
  return Uint8Array.of(
    0,
    bcd(seconds),
    bcd(minutes),
    bcd(hours),
    weekday(year, month, day),
    bcd(day),
    bcd(month) | (year >= 2100 ? 0x80 : 0),
    bcd(year % 100),
  );
}

export class DS3231 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  #hal: Hal | undefined;

  constructor(bus: I2cBusRef, options: DS3231Options) {
    const { sda, scl, address = 0x68, frequency = hz(400_000) } = options;
    this.#bus = bus;
    this.#config = { sda, scl, frequency };
    this.#address = address;
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  async read(): Promise<Result<Ds3231Time, I2cError | "time_lost">> {
    const status = await this.#status();
    if (!status.ok) {
      return status;
    }
    if ((status.value & OSF) !== 0) {
      return err("time_lost");
    }
    const data = new Bytes(7);
    const result = await this.#read(0, data);
    return result.ok ? ok(decode(data)) : result;
  }

  async set(
    year: u16,
    month: u8,
    day: u8,
    hours: u8,
    minutes: u8,
    seconds: u8,
  ): Promise<Result<void, I2cError | "invalid_time">> {
    const time = { year, month, day, hours, minutes, seconds };
    if (!validTime(time)) {
      return err("invalid_time");
    }
    const hal = this.#hal;
    if (hal === undefined) {
      return err("bus_error");
    }
    const set = await hal.i2c.write(this.#bus, this.#address, encode(time));
    if (!set.ok) {
      return set;
    }
    return this.#hal === hal ? this.#clearOsf(hal) : err("bus_error");
  }

  async #clearOsf(hal: Hal): Promise<Result<void, I2cError>> {
    const status = await this.#status();
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    return status.ok
      ? hal.i2c.write(
          this.#bus,
          this.#address,
          Uint8Array.of(STATUS, (status.value & ~OSF) | ALARM_FLAGS),
        )
      : status;
  }

  async #status(): Promise<Result<u8, I2cError>> {
    const data = new Bytes(1);
    const result = await this.#read(STATUS, data);
    return result.ok ? ok(data.get(0)) : result;
  }

  async #read(reg: u8, into: Bytes<number>): Promise<Result<void, I2cError>> {
    return (
      this.#hal?.i2c.writeRead(this.#bus, this.#address, Uint8Array.of(reg), into.raw()) ??
      err("bus_error")
    );
  }
}
