import { type Hal, type Pin, type f32, type u16, asU16 } from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export interface AnalogInputOptions {
  readonly samples?: number;
}

export class AnalogInput implements HalDevice {
  readonly #pin: Pin<number, "adc">;
  readonly #samples: number;
  #hal: Hal | undefined;

  constructor(pin: Pin<number, "adc">, { samples = 1 }: AnalogInputOptions = {}) {
    this.#pin = pin;
    this.#samples = Math.max(1, Math.min(64, asU16(samples)));
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  async read(): Promise<u16> {
    if (this.#hal === undefined) {
      return 0;
    }
    let sum = 0;
    for (let i = 0; i < this.#samples; i += 1) {
      sum += await this.#hal.adc.read(this.#pin);
    }
    return Math.round(sum / this.#samples);
  }

  async readRatio(): Promise<f32> {
    return (await this.read()) / 65_535;
  }
}
