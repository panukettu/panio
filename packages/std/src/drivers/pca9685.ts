import {
  type Hal,
  type Frequency,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type f32,
  type u16,
  type u8,
  err,
  hz,
  ms,
} from "@0xp/panio/hal";

import type { HalDevice, I2cDeviceOptions } from "../types.ts";

export interface PCA9685Options extends I2cDeviceOptions {
  readonly pwmFrequency?: Frequency;
}

export type Pca9685Error = I2cError | "not_initialized" | "invalid_channel";

const OSCILLATOR_HZ = 25_000_000;
const COUNTS = 4096;
const MODE1 = 0;
const AUTO_INCREMENT = 0x20;
const SLEEP = 0x10;
const RESTART = 0x80;

export class PCA9685 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #prescale: number;
  #hal: Hal | undefined;
  #initialized = false;

  constructor(bus: I2cBusRef, options: PCA9685Options) {
    const { sda, scl, address = 0x40, frequency = hz(400_000), pwmFrequency = hz(50) } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
    const divisor = Math.round(OSCILLATOR_HZ / (COUNTS * pwmFrequency.hz));
    this.#prescale = Math.max(3, Math.min(255, divisor - 1));
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
    this.#initialized = false;
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#hal = undefined;
    this.#initialized = false;
  }

  async init(): Promise<Result<void, I2cError>> {
    this.#initialized = false;
    if (this.#hal === undefined) {
      return err("bus_error");
    }
    const setup = [
      Uint8Array.of(MODE1, SLEEP | AUTO_INCREMENT),
      Uint8Array.of(0xfe, this.#prescale),
      Uint8Array.of(MODE1, AUTO_INCREMENT),
    ];
    for (const data of setup) {
      const result = await this.#write(data);
      if (!result.ok) {
        return result;
      }
    }
    await this.#hal.clock.sleep(ms(1));
    const restart = await this.#write(Uint8Array.of(MODE1, RESTART | AUTO_INCREMENT));
    this.#initialized = restart.ok;
    return restart;
  }

  async setDuty(channel: u8, duty: f32): Promise<Result<void, Pca9685Error>> {
    if (!Number.isInteger(channel) || channel < 0 || channel > 15) {
      return err("invalid_channel");
    }
    if (!this.#initialized) {
      return err("not_initialized");
    }
    const on = duty >= 1 ? COUNTS : 0;
    const off = duty <= 0 ? COUNTS : Math.round(duty * (COUNTS - 1));
    const end = on === COUNTS ? 0 : off;
    return this.#write(Uint8Array.of(0x06 + 4 * channel, on, on >> 8, end, end >> 8));
  }

  async setPulseUs(channel: u8, us: u16): Promise<Result<void, Pca9685Error>> {
    const actualFreqHz = OSCILLATOR_HZ / (COUNTS * (this.#prescale + 1));
    return this.setDuty(channel, us / (1_000_000 / actualFreqHz));
  }

  async #write(data: Uint8Array): Promise<Result<void, I2cError>> {
    return this.#hal?.i2c.write(this.#bus, this.#address, data) ?? err("bus_error");
  }
}
