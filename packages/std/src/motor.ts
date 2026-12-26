import { type Hal, type Frequency, type Pin, type f32, type u16, hz } from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export interface ServoOptions {
  readonly minUs?: number;
  readonly maxUs?: number;
  readonly rangeDeg?: number;
}

const SERVO_PERIOD_US = 20_000;

export class Servo implements HalDevice {
  readonly #pin: Pin<number, "pwm">;
  readonly #options: Required<ServoOptions>;
  #hal: Hal | undefined;
  #attached = false;

  constructor(pin: Pin<number, "pwm">, options: ServoOptions = {}) {
    const { minUs = 500, maxUs = 2500, rangeDeg = 180 } = options;
    this.#pin = pin;
    this.#options = { minUs, maxUs, rangeDeg };
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
    this.#attached = false;
  }

  detachHal(): void {
    this.detach();
    this.#hal = undefined;
  }

  write(degrees: f32): void {
    const { minUs, maxUs, rangeDeg } = this.#options;
    const fraction = Math.min(1, Math.max(0, degrees / rangeDeg));
    this.writeUs(minUs + (maxUs - minUs) * fraction);
  }

  writeUs(us: u16): void {
    if (this.#hal === undefined) {
      return;
    }
    if (!this.#attached) {
      this.#hal.pwm.configure(this.#pin, hz(50));
      this.#attached = true;
    }
    this.#hal.pwm.setDuty(this.#pin, Math.max(0, Math.min(us, SERVO_PERIOD_US)) / SERVO_PERIOD_US);
  }

  detach(): void {
    if (this.#attached) {
      this.#hal?.pwm.stop(this.#pin);
      this.#attached = false;
    }
  }
}

export interface MotorOptions {
  readonly in1: Pin<number, "gpio">;
  readonly in2: Pin<number, "gpio">;
  readonly pwmFrequency?: Frequency;
  readonly inverted?: boolean;
}

export class Motor implements HalDevice {
  readonly #pwm: Pin<number, "pwm">;
  readonly #options: Required<MotorOptions>;
  #hal: Hal | undefined;

  constructor(pwm: Pin<number, "pwm">, options: MotorOptions) {
    const { in1, in2, pwmFrequency = hz(1000), inverted = false } = options;
    this.#pwm = pwm;
    this.#options = { in1, in2, pwmFrequency, inverted };
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
    const { in1, in2, pwmFrequency } = this.#options;
    hal.gpio.configure(in1, "output");
    hal.gpio.configure(in2, "output");
    hal.pwm.configure(this.#pwm, pwmFrequency);
    this.coast();
  }

  detachHal(): void {
    this.coast();
    this.#hal?.pwm.stop(this.#pwm);
    this.#hal = undefined;
  }

  drive(speed: f32): void {
    const signed = speed * (this.#options.inverted ? -1 : 1);
    this.#set(signed > 0, signed < 0, Math.min(1, Math.abs(signed)));
  }

  brake(): void {
    this.#set(true, true, 1);
  }

  coast(): void {
    this.#set(false, false, 0);
  }

  #set(first: boolean, second: boolean, duty: f32): void {
    this.#hal?.gpio.write(this.#options.in1, first);
    this.#hal?.gpio.write(this.#options.in2, second);
    this.#hal?.pwm.setDuty(this.#pwm, duty);
  }
}
