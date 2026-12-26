import { type Hal, type Pin, type f32, type u16, asU16 } from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export interface AnalogInputOptions {
  readonly samples?: number;
}

export class AnalogInput implements HalDevice {
  readonly #pin: Pin<number, "adc">;
  readonly #samples: number;
  #hal: Pick<Hal, "adc"> | undefined;

  constructor(pin: Pin<number, "adc">, { samples = 1 }: AnalogInputOptions = {}) {
    this.#pin = pin;
    this.#samples = Math.max(1, Math.min(64, asU16(samples)));
  }

  attachHal({ adc }: Hal): void {
    this.#hal = { adc };
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  async read(): Promise<u16> {
    const hal = this.#hal;
    if (hal === undefined) {
      return 0;
    }
    let sum = 0;
    for (let i = 0; i < this.#samples; i += 1) {
      sum += await hal.adc.read(this.#pin);
      if (this.#hal !== hal) {
        return 0;
      }
    }
    return Math.round(sum / this.#samples);
  }

  async readRatio(): Promise<f32> {
    const hal = this.#hal;
    const value = await this.read();
    return this.#hal === hal ? value / 65_535 : 0;
  }
}
