import {
  Bytes,
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type f32,
  type u16,
  type u8,
  err,
  hz,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice, I2cDeviceOptions } from "../types.ts";

const ANGLE = 0x03;
const STEPS = 16_384;

export type MT6701Options = I2cDeviceOptions;

export interface Mt6701Reading {
  /** 14 bits per turn. */
  readonly raw: u16;
  readonly degrees: f32;
}

export class MT6701 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  #hal: Pick<Hal, "i2c"> | undefined;

  constructor(bus: I2cBusRef, options: MT6701Options) {
    const { sda, scl, address = 0x06, frequency = hz(400_000) } = options;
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

  /** One transfer for both bytes: the angle can change between two. */
  async read(): Promise<Result<Mt6701Reading, I2cError>> {
    const hal = this.#hal;
    if (hal === undefined) {
      return err("bus_error");
    }
    const data = new Bytes(2);
    const command = Uint8Array.of(ANGLE);
    const result = await hal.i2c.writeRead(this.#bus, this.#address, command, data.raw());
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    const raw = (data.get(0) << 6) | (data.get(1) >> 2);
    return result.ok ? ok({ raw, degrees: (raw * 360) / STEPS }) : result;
  }
}
