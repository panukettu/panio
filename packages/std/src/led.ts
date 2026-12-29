import {
  Bytes,
  type Frequency,
  type Hal,
  type NeoPixelOrder,
  type Pin,
  type bool,
  type f32,
  type u8,
  hz,
} from "@0xp/panio/hal";

import type { HalDevice, LedOptions, NeoPixelOptions } from "./types.ts";

export type { LedOptions, NeoPixelOptions } from "./types.ts";

function clampRatio(value: f32): f32 {
  return Math.min(1, Math.max(0, value));
}

function resolveOrder({ order = "grb", rgbw = false }: NeoPixelOptions): NeoPixelOrder {
  if (!rgbw) {
    return order;
  }
  return order.startsWith("g") ? "grbw" : "rgbw";
}

/** `offset` selects the channel: 5 is red, 3 is green, 1 is blue. */
function hsvChannel(offset: number, h: f32, s: f32, v: f32): u8 {
  const sector = (((offset + h / 60) % 6) + 6) % 6;
  const chroma = Math.max(0, Math.min(sector, 4 - sector, 1));
  return Math.round(255 * v * (1 - s * chroma));
}

export class Led<P extends Pin<number, "gpio"> = Pin<number, "gpio">> implements HalDevice {
  readonly pin: P;
  readonly #activeLow: bool;
  readonly #pwmFrequency: Frequency;
  #hal: Hal | undefined;
  #on = false;
  #pwmPin: Pin<number, "pwm"> | undefined;

  constructor(pin: P, options: LedOptions = {}) {
    this.pin = pin;
    this.#activeLow = options.activeLow ?? false;
    this.#pwmFrequency = options.pwmFrequency ?? hz(1000);
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
    this.#pwmPin = undefined;
    hal.gpio.configure(this.pin, "output");
    this.off();
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  on(): void {
    this.set(true);
  }

  off(): void {
    this.set(false);
  }

  toggle(): void {
    this.set(!this.#on);
  }

  set(on: bool): void {
    if (this.#pwmPin !== undefined) {
      this.#hal?.pwm.stop(this.#pwmPin);
      this.#pwmPin = undefined;
      this.#hal?.gpio.configure(this.pin, "output");
    }
    this.#hal?.gpio.write(this.pin, on !== this.#activeLow);
    this.#on = on;
  }

  isOn(): bool {
    return this.#on;
  }

  setBrightness(this: Led<Pin<number, "gpio" | "pwm">>, duty: f32): void {
    const level = clampRatio(duty);
    if (this.#pwmPin === undefined) {
      this.#pwmPin = this.pin;
      this.#hal?.pwm.configure(this.pin, this.#pwmFrequency);
    }
    this.#hal?.pwm.setDuty(this.pin, this.#activeLow ? 1 - level : level);
    this.#on = level > 0;
  }
}

export class NeoPixel<N extends number> implements HalDevice {
  readonly count: N;
  readonly #pin: Pin<number, "neopixel">;
  readonly #order: NeoPixelOrder;
  readonly #channels: number;
  readonly #pixels: Bytes<number>;
  #hal: Hal | undefined;

  constructor(pin: Pin<number, "neopixel">, count: N, options: NeoPixelOptions = {}) {
    this.count = count;
    this.#pin = pin;
    this.#order = resolveOrder(options);
    this.#channels = this.#order.length;
    this.#pixels = new Bytes(count * this.#channels);
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  setPixel(index: number, r: u8, g: u8, b: u8, w: u8 = 0): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) {
      return;
    }
    const offset = index * this.#channels;
    this.#pixels.set(offset, r);
    this.#pixels.set(offset + 1, g);
    this.#pixels.set(offset + 2, b);
    if (this.#channels === 4) {
      this.#pixels.set(offset + 3, w);
    }
  }

  /** `h` is in degrees, `s` and `v` are 0..1 ratios. */
  setHsv(index: number, h: f32, s: f32, v: f32): void {
    const saturation = clampRatio(s);
    const value = clampRatio(v);
    this.setPixel(
      index,
      hsvChannel(5, h, saturation, value),
      hsvChannel(3, h, saturation, value),
      hsvChannel(1, h, saturation, value),
    );
  }

  fill(r: u8, g: u8, b: u8, w: u8 = 0): void {
    for (let index = 0; index < this.count; index += 1) {
      this.setPixel(index, r, g, b, w);
    }
  }

  clear(): void {
    this.#pixels.fill(0);
  }

  async show(): Promise<void> {
    await this.#hal?.neopixel.write(this.#pin, this.raw(), this.#order);
  }

  raw(): Uint8Array {
    return this.#pixels.raw();
  }
}
