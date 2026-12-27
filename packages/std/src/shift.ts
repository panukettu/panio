import type { GpioHal, Hal, Pin, u8 } from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

type GpioPin = Pin<number, "gpio">;

export type BitOrder = "msb" | "lsb";

/** Bit numbers in the order in which they are on the wire. */
const BITS: Readonly<Record<BitOrder, readonly number[]>> = {
  msb: [7, 6, 5, 4, 3, 2, 1, 0],
  lsb: [0, 1, 2, 3, 4, 5, 6, 7],
};

function pulse(gpio: GpioHal, pin: GpioPin): void {
  gpio.write(pin, true);
  gpio.write(pin, false);
}

export interface ShiftOutOptions {
  /** RCLK of a 74HC595. A 74HC164 has none: its outputs change while the bits move. */
  readonly latch?: GpioPin;
  /** `"msb"` by default. */
  readonly bitOrder?: BitOrder;
}

/** Outputs of a 74HC595 or 74HC164, or of a chain of them. */
export class ShiftOut implements HalDevice {
  readonly #data: GpioPin;
  readonly #clock: GpioPin;
  readonly #latch: GpioPin | undefined;
  readonly #bits: readonly number[];
  #gpio: GpioHal | undefined;

  constructor(
    dataPin: GpioPin,
    clockPin: GpioPin,
    { latch, bitOrder = "msb" }: ShiftOutOptions = {},
  ) {
    this.#data = dataPin;
    this.#clock = clockPin;
    this.#latch = latch;
    this.#bits = BITS[bitOrder];
  }

  attachHal({ gpio }: Hal): void {
    this.#gpio = gpio;
    for (const pin of [this.#data, this.#clock, this.#latch]) {
      if (pin !== undefined) {
        gpio.configure(pin, "output");
        gpio.write(pin, false);
      }
    }
  }

  detachHal(): void {
    this.#gpio = undefined;
  }

  writeByte(value: u8): void {
    this.write([value]);
  }

  /** The first byte moves on to the last chip of a chain. All outputs change at the end. */
  write(data: readonly u8[]): void {
    const gpio = this.#gpio;
    if (gpio === undefined) {
      return;
    }
    for (const value of data) {
      this.#shift(gpio, value);
    }
    if (this.#latch !== undefined) {
      pulse(gpio, this.#latch);
    }
  }

  /** The chips take a bit on each rising edge of the clock. */
  #shift(gpio: GpioHal, value: u8): void {
    for (const bit of this.#bits) {
      gpio.write(this.#data, ((value >> bit) & 1) === 1);
      pulse(gpio, this.#clock);
    }
  }
}

export interface ShiftInOptions {
  /** `"msb"` by default. */
  readonly bitOrder?: BitOrder;
}

/** Inputs of a 74HC165, or of a chain of them. */
export class ShiftIn implements HalDevice {
  readonly #data: GpioPin;
  readonly #clock: GpioPin;
  readonly #load: GpioPin;
  readonly #bits: readonly number[];
  #gpio: GpioHal | undefined;

  constructor(
    dataPin: GpioPin,
    clockPin: GpioPin,
    loadPin: GpioPin,
    { bitOrder = "msb" }: ShiftInOptions = {},
  ) {
    this.#data = dataPin;
    this.#clock = clockPin;
    this.#load = loadPin;
    this.#bits = BITS[bitOrder];
  }

  attachHal({ gpio }: Hal): void {
    this.#gpio = gpio;
    gpio.configure(this.#data, "input");
    gpio.configure(this.#clock, "output");
    gpio.write(this.#clock, false);
    gpio.configure(this.#load, "output");
    gpio.write(this.#load, true);
  }

  detachHal(): void {
    this.#gpio = undefined;
  }

  /** 0 while no HAL is attached. */
  readByte(): u8 {
    const bytes: u8[] = [0];
    this.read(bytes);
    return bytes[0] ?? 0;
  }

  /** Fills `into`. The first byte is of the chip that the data pin is connected to. */
  read(into: u8[]): void {
    const gpio = this.#gpio;
    if (gpio === undefined) {
      return;
    }
    gpio.write(this.#load, false);
    gpio.write(this.#load, true);
    for (const index of into.keys()) {
      into[index] = this.#shift(gpio);
    }
  }

  /** Loading puts the first bit on the data pin. Each rising edge of the clock brings the next. */
  #shift(gpio: GpioHal): u8 {
    let value = 0;
    for (const bit of this.#bits) {
      value |= Number(gpio.read(this.#data)) << bit;
      pulse(gpio, this.#clock);
    }
    return value;
  }
}
