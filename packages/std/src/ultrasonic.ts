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
type UltrasonicHal = Pick<Hal, "gpio" | "clock">;

async function timeout(clock: ClockHal, limit: Duration): Promise<Result<never, "timeout">> {
  await clock.sleep(limit);
  return err("timeout");
}

export class Ultrasonic implements HalDevice {
  readonly #trigger: Pin<number, "gpio">;
  readonly #echo: Pin<number, "gpio">;
  readonly #maxUs: u32;
  readonly #timeout: Duration;
  #hal: UltrasonicHal | undefined;
  #cancel: (() => void) | undefined;

  constructor(
    trigger: Pin<number, "gpio">,
    echo: Pin<number, "gpio">,
    { maxDistanceCm = 400 }: UltrasonicOptions = {},
  ) {
    this.#trigger = trigger;
    this.#echo = echo;
    this.#maxUs = maxDistanceCm * US_PER_CM;
    this.#timeout = us(this.#maxUs + 2000);
  }

  attachHal({ gpio, clock }: Hal): void {
    this.detachHal();
    this.#hal = { gpio, clock };
    gpio.configure(this.#trigger, "output");
    gpio.configure(this.#echo, "input");
    gpio.write(this.#trigger, false);
  }

  detachHal(): void {
    this.#hal?.gpio.write(this.#trigger, false);
    this.#hal = undefined;
    this.#cancel?.();
  }

  async read(): Promise<Result<f32, "timeout">> {
    const hal = this.#hal;
    if (hal === undefined || this.#cancel !== undefined) {
      return err("timeout");
    }
    hal.gpio.write(this.#trigger, true);
    await hal.clock.sleep(us(10));
    if (this.#hal !== hal || this.#cancel !== undefined) {
      return err("timeout");
    }
    const distance = this.#measure(hal);
    hal.gpio.write(this.#trigger, false);
    return distance;
  }

  async #measure({ gpio, clock }: UltrasonicHal): Promise<Result<f32, "timeout">> {
    let rise: u32 | undefined;
    const echo = new Promise<Result<f32, "timeout">>((resolve) => {
      const unsubscribe = gpio.edge(this.#echo, "both").subscribe((high) => {
        if (high) {
          rise = clock.nowUs();
        } else if (rise !== undefined) {
          const echoUs = (clock.nowUs() - rise) >>> 0;
          resolve(echoUs <= this.#maxUs ? ok(echoUs / US_PER_CM) : err("timeout"));
        }
      });
      this.#cancel = () => {
        unsubscribe();
        this.#cancel = undefined;
        resolve(err("timeout"));
      };
    });
    const cancel = this.#cancel;
    try {
      return await Promise.race([echo, timeout(clock, this.#timeout)]);
    } finally {
      if (this.#cancel === cancel) {
        cancel?.();
      }
    }
  }
}
