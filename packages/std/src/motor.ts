import {
  type Hal,
  type Frequency,
  type Pin,
  type PwmHal,
  type f32,
  type u16,
  hz,
} from "@0xp/panio/hal";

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

interface MotorTuning {
  readonly pwmFrequency?: Frequency;
  readonly inverted?: boolean;
}

export interface MotorOptions extends MotorTuning {
  readonly in1: Pin<number, "gpio">;
  readonly in2: Pin<number, "gpio">;
}

export interface TwoPinMotorOptions extends MotorTuning {
  readonly in1: Pin<number, "pwm">;
  readonly in2: Pin<number, "pwm">;
}

type MotorArgs =
  | readonly [options: TwoPinMotorOptions]
  | readonly [pwm: Pin<number, "pwm">, options: MotorOptions];

/** Without a `pwm` pin, `in1` and `in2` carry the duty themselves. */
type MotorWiring =
  | (Pick<TwoPinMotorOptions, "in1" | "in2"> & { readonly pwm: undefined })
  | (Pick<MotorOptions, "in1" | "in2"> & { readonly pwm: Pin<number, "pwm"> });

function motorWiring(args: MotorArgs): MotorWiring {
  if (args.length === 1) {
    const [{ in1, in2 }] = args;
    return { pwm: undefined, in1, in2 };
  }
  const [pwm, { in1, in2 }] = args;
  return { pwm, in1, in2 };
}

function pwmPins(wiring: MotorWiring): readonly Pin<number, "pwm">[] {
  return wiring.pwm === undefined ? [wiring.in1, wiring.in2] : [wiring.pwm];
}

/**
 * Takes a `pwm` pin for bridges with an enable input. Without one, PWM on `in1` and `in2` drives
 * IN1/IN2 bridges such as the L298N Mini or MX1508; a classic L298 with EN tied high then brakes
 * where these coast.
 */
export class Motor implements HalDevice {
  readonly #wiring: MotorWiring;
  readonly #frequency: Frequency;
  readonly #inverted: boolean;
  #hal: Hal | undefined;

  constructor(options: TwoPinMotorOptions);
  constructor(pwm: Pin<number, "pwm">, options: MotorOptions);
  constructor(...args: MotorArgs) {
    const { pwmFrequency = hz(1000), inverted = false } = args.length === 1 ? args[0] : args[1];
    this.#wiring = motorWiring(args);
    this.#frequency = pwmFrequency;
    this.#inverted = inverted;
  }

  attachHal(hal: Hal): void {
    this.detachHal();
    if (this.#wiring.pwm !== undefined) {
      hal.gpio.configure(this.#wiring.in1, "output");
      hal.gpio.configure(this.#wiring.in2, "output");
    }
    this.#startPwm(hal.pwm);
    this.#hal = hal;
    this.coast();
  }

  detachHal(): void {
    this.coast();
    for (const pin of pwmPins(this.#wiring)) {
      this.#hal?.pwm.stop(pin);
    }
    this.#hal = undefined;
  }

  /** From -1 to 1. `NaN` coasts. */
  drive(speed: f32): void {
    const signed = speed * (this.#inverted ? -1 : 1);
    this.#set(signed > 0, signed < 0, Math.min(1, Math.abs(signed)) || 0);
  }

  brake(): void {
    this.#set(true, true, 1);
  }

  coast(): void {
    this.#set(false, false, 0);
  }

  /** On every pin or on none. */
  #startPwm(pwm: PwmHal): void {
    const started: Pin<number, "pwm">[] = [];
    try {
      for (const pin of pwmPins(this.#wiring)) {
        pwm.configure(pin, this.#frequency);
        started.push(pin);
      }
    } catch (error) {
      for (const pin of started) {
        pwm.stop(pin);
      }
      throw error;
    }
  }

  #set(first: boolean, second: boolean, duty: f32): void {
    if (this.#hal === undefined) {
      return;
    }
    const { gpio, pwm } = this.#hal;
    const wiring = this.#wiring;
    if (wiring.pwm === undefined) {
      pwm.setDuty(wiring.in1, first ? duty : 0);
      pwm.setDuty(wiring.in2, second ? duty : 0);
      return;
    }
    gpio.write(wiring.in1, first);
    gpio.write(wiring.in2, second);
    pwm.setDuty(wiring.pwm, duty);
  }
}
