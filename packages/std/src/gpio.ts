import {
  HIGH,
  LOW,
  NONE,
  type EventEmitter,
  type EventSource,
  type GpioHal,
  type GpioPull,
  type Hal,
  type InputPull,
  type Pin,
  type PinLevel,
  type bool,
  createEventSource,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export { HIGH, LOW, NONE, type InputPull, type PinLevel } from "@0xp/panio/hal";

function pullOf(pull: InputPull): GpioPull {
  if (pull === NONE) {
    return "none";
  }
  return pull ? "up" : "down";
}

export class Out implements HalDevice {
  readonly #pin: Pin<number, "gpio">;
  readonly #initial: PinLevel;
  #gpio: GpioHal | undefined;
  #level: PinLevel;

  constructor(pin: Pin<number, "gpio">, initial: PinLevel = LOW) {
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
    this.write(HIGH);
  }

  low(): void {
    this.write(LOW);
  }

  toggle(): void {
    this.write(!this.#level);
  }

  /** The level written last. */
  value(): bool {
    return this.#level;
  }
}

/** Reports every edge. `Button` debounces. */
export class In implements HalDevice {
  readonly change: EventSource<bool>;
  readonly rise: EventSource;
  readonly fall: EventSource;
  readonly #change: EventEmitter<bool>;
  readonly #rise: EventEmitter;
  readonly #fall: EventEmitter;
  readonly #pin: Pin<number, "gpio">;
  readonly #pull: GpioPull;
  readonly #activeLow: bool;
  #gpio: GpioHal | undefined;
  #unsubscribe: (() => void) | undefined;

  constructor(pin: Pin<number, "gpio">, pull: InputPull = NONE) {
    this.#pin = pin;
    this.#pull = pullOf(pull);
    this.#activeLow = pull === HIGH;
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

  /** Polarity-aware level; false while no HAL is attached. */
  active(): bool {
    return this.#gpio === undefined ? false : this.#gpio.read(this.#pin) !== this.#activeLow;
  }

  async #onEdge(level: bool): Promise<void> {
    await Promise.all([this.#change.emit(level), (level ? this.#rise : this.#fall).emit()]);
  }
}
