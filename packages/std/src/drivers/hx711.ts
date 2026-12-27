import {
  type GpioHal,
  type Hal,
  type Pin,
  type Result,
  type bool,
  type f32,
  type i32,
  type u8,
  asI32,
  asU8,
  err,
  ms,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice } from "../types.ts";

const POLL_MS = 5;
const MAX_POLLS = 100;
const DATA_BITS = 24;
const POWER_UP_GAIN = 128;
/** The pulses after the data bits select input and gain of the next conversion. */
const GAIN_PULSES = { 128: 1, 32: 2, 64: 3 };

export interface Hx711Options {
  /** 128 and 64 amplify input A, 32 amplifies input B. 128 by default. */
  readonly gain?: keyof typeof GAIN_PULSES;
  /** Raw counts per unit of `read`; 1 by default. */
  readonly scale?: f32;
  /** Raw counts at zero load; 0 by default. */
  readonly offset?: i32;
}

export class HX711 implements HalDevice {
  readonly #dout: Pin<number, "gpio">;
  readonly #sck: Pin<number, "gpio">;
  readonly #gain: keyof typeof GAIN_PULSES;
  #scale: f32 = 1;
  #offset: i32 = 0;
  #hal: Pick<Hal, "gpio" | "clock"> | undefined;
  #gainSelected = false;

  constructor(dout: Pin<number, "gpio">, sck: Pin<number, "gpio">, options: Hx711Options = {}) {
    const { gain = POWER_UP_GAIN, scale = 1, offset = 0 } = options;
    this.#dout = dout;
    this.#sck = sck;
    this.#gain = gain;
    this.setScale(scale);
    this.setOffset(offset);
  }

  /** The pull-up keeps a missing chip "not ready". */
  attachHal({ gpio, clock }: Hal): void {
    this.#hal = { gpio, clock };
    this.#gainSelected = false;
    gpio.configure(this.#dout, "input", "up");
    gpio.configure(this.#sck, "output");
    gpio.write(this.#sck, false);
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  /** Signed 24 bits. Drops the first conversion if it ran at another gain. */
  async readRaw(): Promise<Result<i32, "timeout">> {
    if (!this.#gainSelected && this.#gain !== POWER_UP_GAIN) {
      const dropped = await this.#convert();
      if (!dropped.ok) {
        return dropped;
      }
    }
    return this.#convert();
  }

  async read(): Promise<Result<f32, "timeout">> {
    const raw = await this.readRaw();
    return raw.ok ? ok((raw.value - this.#offset) / this.#scale) : raw;
  }

  /** Makes the average of 1 to 255 samples the zero of `read`. */
  async tare(samples: u8 = 10): Promise<Result<void, "timeout">> {
    const count = Math.max(1, asU8(samples));
    let sum = 0;
    for (let taken = 0; taken < count; taken += 1) {
      const raw = await this.readRaw();
      if (!raw.ok) {
        return raw;
      }
      sum += raw.value;
    }
    this.setOffset(sum / count);
    return ok(undefined);
  }

  /** Ignores 0 and values that are not finite. */
  setScale(scale: f32): void {
    if (Number.isFinite(scale) && scale !== 0) {
      this.#scale = scale;
    }
  }

  setOffset(offset: i32): void {
    this.#offset = asI32(offset);
  }

  async #convert(): Promise<Result<i32, "timeout">> {
    const hal = this.#hal;
    if (hal === undefined) {
      return err("timeout");
    }
    for (let polls = 0; this.#hal === hal; polls += 1) {
      if (!hal.gpio.read(this.#dout)) {
        this.#gainSelected = true;
        return ok(this.#shift(hal.gpio));
      }
      if (polls === MAX_POLLS) {
        this.#gainSelected = false;
        break;
      }
      await hal.clock.sleep(ms(POLL_MS));
    }
    return err("timeout");
  }

  #shift(gpio: GpioHal): i32 {
    let raw = 0;
    for (let bit = 0; bit < DATA_BITS; bit += 1) {
      raw = (raw << 1) | Number(this.#pulse(gpio));
    }
    for (let pulse = 0; pulse < GAIN_PULSES[this.#gain]; pulse += 1) {
      this.#pulse(gpio);
    }
    return (raw << 8) >> 8;
  }

  /** The bit it shifts out stays on dout until the next one. */
  #pulse(gpio: GpioHal): bool {
    gpio.write(this.#sck, true);
    gpio.write(this.#sck, false);
    return gpio.read(this.#dout);
  }
}
