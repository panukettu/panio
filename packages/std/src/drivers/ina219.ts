import {
  Bytes,
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type f32,
  type u8,
  err,
  hz,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice, I2cDeviceOptions } from "../types.ts";

export interface INA219Options extends I2cDeviceOptions {
  readonly shuntOhms?: f32;
}

export interface Ina219Reading {
  readonly busVolts: f32;
  readonly shuntVolts: f32;
  readonly currentAmps: f32;
  readonly powerWatts: f32;
}

export class INA219 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #shuntOhms: f32;
  #hal: Hal | undefined;

  constructor(bus: I2cBusRef, options: INA219Options) {
    const { sda, scl, address = 0x40, frequency = hz(400_000), shuntOhms = 0.1 } = options;
    this.#bus = bus;
    this.#config = { sda, scl, frequency };
    this.#address = address;
    this.#shuntOhms = shuntOhms;
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  async read(): Promise<Result<Ina219Reading, I2cError>> {
    const shunt = await this.#word(0x01);
    if (!shunt.ok) {
      return shunt;
    }
    const bus = await this.#word(0x02);
    if (!bus.ok) {
      return bus;
    }
    const busVolts = (bus.value >>> 3) * 0.004;
    const shuntVolts = ((shunt.value << 16) >> 16) * 10e-6;
    const currentAmps = shuntVolts / this.#shuntOhms;
    return ok({ busVolts, shuntVolts, currentAmps, powerWatts: busVolts * currentAmps });
  }

  async #word(register: u8): Promise<Result<number, I2cError>> {
    if (this.#hal === undefined) {
      return err("bus_error");
    }
    const data = new Bytes(2);
    const result = await this.#hal.i2c.writeRead(
      this.#bus,
      this.#address,
      Uint8Array.of(register),
      data.raw(),
    );
    return result.ok ? ok((data.get(0) << 8) | data.get(1)) : result;
  }
}
