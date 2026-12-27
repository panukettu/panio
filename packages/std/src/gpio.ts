import {
  type EventEmitter,
  type EventSource,
  type GpioHal,
  type GpioPull,
  type Hal,
  type Pin,
  type bool,
  createEventSource,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export interface DigitalOutOptions {
  /** Level on attach; low by default. */
  readonly initial?: bool;
}

export class DigitalOut implements HalDevice {
  readonly #pin: Pin<number, "gpio">;
  readonly #initial: bool;
  #gpio: GpioHal | undefined;
  #level: bool;

  constructor(pin: Pin<number, "gpio">, { initial = false }: DigitalOutOptions = {}) {
    this.#pin = pin;
    this.#initial = initial;
    this.#level = initial;
  }

  attachHal({ gpio }: Hal): void {
    this.#gpio = gpio;
    gpio.configure(this.#pin, "output");
    this.write(this.#initial);
  }

  detachHal(): void {
    this.#gpio = undefined;
  }

  write(high: bool): void {
    this.#level = high;
    this.#gpio?.write(this.#pin, high);
  }

  high(): void {
    this.write(true);
  }

  low(): void {
    this.write(false);
  }

  toggle(): void {
    this.write(!this.#level);
  }

  /** The level written last. */
  value(): bool {
    return this.#level;
  }
}

export interface DigitalInOptions {
  /** `"none"` by default. */
  readonly pull?: GpioPull;
}

/** Reports every edge. `Button` debounces. */
export class DigitalIn implements HalDevice {
  readonly change: EventSource<bool>;
  readonly rise: EventSource;
  readonly fall: EventSource;
  readonly #change: EventEmitter<bool>;
  readonly #rise: EventEmitter;
  readonly #fall: EventEmitter;
  readonly #pin: Pin<number, "gpio">;
  readonly #pull: GpioPull;
  #gpio: GpioHal | undefined;
  #unsubscribe: (() => void) | undefined;

  constructor(pin: Pin<number, "gpio">, { pull = "none" }: DigitalInOptions = {}) {
    this.#pin = pin;
    this.#pull = pull;
    this.#change = createEventSource<bool>(`${pin.name}.change`);
    this.#rise = createEventSource(`${pin.name}.rise`);
    this.#fall = createEventSource(`${pin.name}.fall`);
    this.change = this.#change.source;
    this.rise = this.#rise.source;
    this.fall = this.#fall.source;
  }

  attachHal({ gpio }: Hal): void {
    this.detachHal();
    this.#gpio = gpio;
    gpio.configure(this.#pin, "input", this.#pull);
    this.#unsubscribe = gpio
      .edge(this.#pin, "both")
      .subscribe(async (level) => this.#onEdge(level));
  }

  detachHal(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#gpio = undefined;
  }

  /** Low while no HAL is attached. */
  read(): bool {
    return this.#gpio?.read(this.#pin) ?? false;
  }

  async #onEdge(level: bool): Promise<void> {
    await Promise.all([this.#change.emit(level), (level ? this.#rise : this.#fall).emit()]);
  }
}
