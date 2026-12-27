import {
  Bytes,
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type bool,
  type f32,
  type u16,
  type u8,
  err,
  hz,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice, I2cDeviceOptions } from "../types.ts";

/** RAW ANGLE follows it. */
const STATUS = 0x0b;
const STEPS = 4096;

export type AS5600Options = I2cDeviceOptions;

export interface As5600Reading {
  /** 12 bits per turn. */
  readonly raw: u16;
  readonly degrees: f32;
  readonly magnetDetected: bool;
  readonly magnetTooWeak: bool;
  readonly magnetTooStrong: bool;
}

function decode(data: Bytes<3>): As5600Reading {
  const status = data.get(0);
  const raw = ((data.get(1) & 0x0f) << 8) | data.get(2);
  return {
    raw,
    degrees: (raw * 360) / STEPS,
    magnetDetected: (status & 0x20) !== 0,
    magnetTooWeak: (status & 0x10) !== 0,
    magnetTooStrong: (status & 0x08) !== 0,
  };
}

export class AS5600 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  #hal: Pick<Hal, "i2c"> | undefined;

  constructor(bus: I2cBusRef, options: AS5600Options) {
    const { sda, scl, address = 0x36, frequency = hz(400_000) } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
  }

  attachHal({ i2c }: Hal): void {
    this.#hal = { i2c };
    i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  /** One transfer, so that the magnet flags belong to the angle. */
  async read(): Promise<Result<As5600Reading, I2cError>> {
    const hal = this.#hal;
    if (hal === undefined) {
      return err("bus_error");
    }
    const data = new Bytes(3);
    const command = Uint8Array.of(STATUS);
    const result = await hal.i2c.writeRead(this.#bus, this.#address, command, data.raw());
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    return result.ok ? ok(decode(data)) : result;
  }
}
