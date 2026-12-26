import {
  type Hal,
  type Pin,
  type Result,
  type f32,
  type u32,
  type Duration,
  type ClockHal,
  err,
  ok,
  us,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export interface UltrasonicOptions {
  readonly maxDistanceCm?: number;
}

const US_PER_CM = 58;

async function timeout(clock: ClockHal, limit: Duration): Promise<Result<never, "timeout">> {
  await clock.sleep(limit);
  return err("timeout");
}

export class Ultrasonic implements HalDevice {
  readonly #trigger: Pin<number, "gpio">;
  readonly #echo: Pin<number, "gpio">;
  readonly #timeout: Duration;
  #hal: Hal | undefined;

  constructor(
    trigger: Pin<number, "gpio">,
    echo: Pin<number, "gpio">,
    { maxDistanceCm = 400 }: UltrasonicOptions = {},
  ) {
    this.#trigger = trigger;
    this.#echo = echo;
    this.#timeout = us(maxDistanceCm * US_PER_CM + 2000);
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
    hal.gpio.configure(this.#trigger, "output");
    hal.gpio.configure(this.#echo, "input");
    hal.gpio.write(this.#trigger, false);
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  async read(): Promise<Result<f32, "timeout">> {
    const hal = this.#hal;
    if (hal === undefined) {
      return err("timeout");
    }
    hal.gpio.write(this.#trigger, true);
    await hal.clock.sleep(us(10));
    const distance = this.#measure(hal);
    hal.gpio.write(this.#trigger, false);
    return distance;
  }

  async #measure({ gpio, clock }: Hal): Promise<Result<f32, "timeout">> {
    let rise: u32 | undefined;
    let unsubscribe: (() => void) | undefined;
    const echo = new Promise<Result<f32, "timeout">>((resolve) => {
      unsubscribe = gpio.edge(this.#echo, "both").subscribe((high) => {
        if (high) {
          rise = clock.nowUs();
        } else if (rise !== undefined) {
          resolve(ok(((clock.nowUs() - rise) >>> 0) / US_PER_CM));
        }
      });
    });
    try {
      return await Promise.race([echo, timeout(clock, this.#timeout)]);
    } finally {
      unsubscribe?.();
    }
  }
}
