import {
  Bytes,
  Channel,
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type f32,
  type u8,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice, I2cDeviceOptions } from "../types.ts";

const PGA = { 6144: 0, 4096: 1, 2048: 2, 1024: 3, 512: 4, 256: 5 };
const OS = 0x80_00;

export interface ADS1115Options extends I2cDeviceOptions {
  readonly rangeMv?: keyof typeof PGA;
}

interface Converter extends Pick<Hal, "i2c" | "clock"> {
  readonly queue: Channel<void, 1>;
}

export class ADS1115 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #rangeMv: keyof typeof PGA;
  #hal: Converter | undefined;

  constructor(bus: I2cBusRef, options: ADS1115Options) {
    const { sda, scl, address = 0x48, frequency = hz(400_000), rangeMv = 4096 } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
    this.#rangeMv = rangeMv;
  }

  attachHal({ i2c, clock }: Hal): void {
    this.#hal = { i2c, clock, queue: new Channel(1) };
    i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  async read(channel: u8): Promise<Result<f32, I2cError | "invalid_channel">> {
    if (!Number.isInteger(channel) || channel < 0 || channel > 3) {
      return err("invalid_channel");
    }
    const hal = this.#hal;
    if (hal === undefined) {
      return err("bus_error");
    }
    await hal.queue.send(undefined);
    try {
      if (this.#hal !== hal) {
        return err("bus_error");
      }
      const sample = await this.#convert(hal, channel);
      return this.#hal === hal ? sample : err("bus_error");
    } finally {
      hal.queue.tryRecv();
    }
  }

  async #convert(hal: Converter, channel: u8): Promise<Result<f32, I2cError>> {
    const config = OS | ((4 + channel) << 12) | (PGA[this.#rangeMv] << 9) | 0x01_83;
    const start = await hal.i2c.write(
      this.#bus,
      this.#address,
      Uint8Array.of(1, config >> 8, config),
    );
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    if (!start.ok) {
      return start;
    }
    const sample = await this.#poll(hal);
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    return sample.ok
      ? ok((((sample.value << 16) >> 16) / 32_768) * (this.#rangeMv / 1000))
      : sample;
  }

  async #poll(hal: Converter): Promise<Result<number, I2cError>> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await hal.clock.sleep(ms(attempt === 0 ? 9 : 1));
      if (this.#hal !== hal) {
        return err("bus_error");
      }
      const config = await this.#word(hal, 1);
      if (this.#hal !== hal) {
        return err("bus_error");
      }
      if (!config.ok) {
        return config;
      }
      if ((config.value & OS) !== 0) {
        return this.#word(hal, 0);
      }
    }
    return err("timeout");
  }

  async #word(hal: Converter, register: u8): Promise<Result<number, I2cError>> {
    const data = new Bytes(2);
    const result = await hal.i2c.writeRead(
      this.#bus,
      this.#address,
      Uint8Array.of(register),
      data.raw(),
    );
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    return result.ok ? ok((data.get(0) << 8) | data.get(1)) : result;
  }
}
