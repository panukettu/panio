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
type Pca9685Hal = Pick<Hal, "i2c" | "clock">;

const OSCILLATOR_HZ = 25_000_000;
const COUNTS = 4096;
const MODE1 = 0;
const AUTO_INCREMENT = 0x20;
const SLEEP = 0x10;
const RESTART = 0x80;

function dutyRegisters(channel: u8, duty: f32): Uint8Array {
  const ticks = duty > 0 ? Math.round(Math.min(1, duty) * COUNTS) : 0;
  const on = ticks >= COUNTS ? COUNTS : 0;
  const off = ticks <= 0 ? COUNTS : ticks - on;
  return Uint8Array.of(0x06 + 4 * channel, on, on >> 8, off, off >> 8);
}

export class PCA9685 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #prescale: number;
  #hal: Pca9685Hal | undefined;
  #initialized = false;

  constructor(bus: I2cBusRef, options: PCA9685Options) {
    const { sda, scl, address = 0x40, frequency = hz(400_000), pwmFrequency = hz(50) } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
    const divisor = Math.round(OSCILLATOR_HZ / (COUNTS * pwmFrequency.hz));
    this.#prescale = Math.max(3, Math.min(255, divisor - 1));
  }

  attachHal({ i2c, clock }: Hal): void {
    this.#hal = { i2c, clock };
    this.#initialized = false;
    i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#hal = undefined;
    this.#initialized = false;
  }

  async init(): Promise<Result<void, I2cError>> {
    this.#initialized = false;
    const hal = this.#hal;
    if (hal === undefined) {
      return err("bus_error");
    }
    const restart = await this.#setup(hal);
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    this.#initialized = restart.ok;
    return restart;
  }

  async #setup(hal: Pca9685Hal): Promise<Result<void, I2cError>> {
    const setup = [
      Uint8Array.of(MODE1, SLEEP | AUTO_INCREMENT),
      Uint8Array.of(0xfe, this.#prescale),
      Uint8Array.of(MODE1, AUTO_INCREMENT),
    ];
    for (const data of setup) {
      const result = await hal.i2c.write(this.#bus, this.#address, data);
      if (this.#hal !== hal) {
        return err("bus_error");
      }
      if (!result.ok) {
        return result;
      }
    }
    await hal.clock.sleep(ms(1));
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    return hal.i2c.write(this.#bus, this.#address, Uint8Array.of(MODE1, RESTART | AUTO_INCREMENT));
  }

  async setDuty(channel: u8, duty: f32): Promise<Result<void, Pca9685Error>> {
    if (!Number.isInteger(channel) || channel < 0 || channel > 15) {
      return err("invalid_channel");
    }
    const hal = this.#hal;
    if (!this.#initialized || hal === undefined) {
      return err("not_initialized");
    }
    const result = await hal.i2c.write(this.#bus, this.#address, dutyRegisters(channel, duty));
    return this.#hal === hal ? result : err("bus_error");
  }

  async setPulseUs(channel: u8, us: u16): Promise<Result<void, Pca9685Error>> {
    const actualFreqHz = OSCILLATOR_HZ / (COUNTS * (this.#prescale + 1));
    return this.setDuty(channel, us / (1_000_000 / actualFreqHz));
  }
}
