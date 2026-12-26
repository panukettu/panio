import { type Duration, type Hal, type Pin, type f32, type u16, hz } from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export interface BuzzerOptions {
  readonly volume?: f32;
}

export class Buzzer implements HalDevice {
  readonly #pin: Pin<number, "pwm">;
  readonly #duty: f32;
  #hal: Hal | undefined;
  #generation = 0;

  constructor(pin: Pin<number, "pwm">, { volume = 1 }: BuzzerOptions = {}) {
    this.#pin = pin;
    this.#duty = Math.min(1, Math.max(0, volume)) * 0.5;
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
  }

  detachHal(): void {
    this.off();
    this.#hal = undefined;
  }

  tone(frequencyHz: u16): void {
    if (frequencyHz <= 0) {
      this.off();
      return;
    }
    this.#generation += 1;
    this.#hal?.pwm.configure(this.#pin, hz(frequencyHz));
    this.#hal?.pwm.setDuty(this.#pin, this.#duty);
  }

  off(): void {
    this.#generation += 1;
    this.#hal?.pwm.stop(this.#pin);
  }

  async beep(frequencyHz: u16, duration: Duration): Promise<void> {
    this.tone(frequencyHz);
    const generation = this.#generation;
    await this.#hal?.clock.sleep(duration);
    if (generation === this.#generation) {
      this.off();
    }
  }
}
