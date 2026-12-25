import {
  type EventSource,
  type Hal,
  type Pin,
  type bool,
  type u32,
  createEventSource,
  ms,
} from "@0xp/panio/hal";

import type { ButtonEmitters, ButtonOptions, HalDevice } from "./types.ts";

export type { ButtonOptions } from "./types.ts";

function resolveOptions(options: ButtonOptions): Required<ButtonOptions> {
  const { pull = "none", debounceMs = 25, longPressMs = 500, activeLow = pull === "up" } = options;
  return { pull, debounceMs, longPressMs, activeLow };
}

function createEmitters(name: string): ButtonEmitters {
  return {
    press: createEventSource(`${name}.press`),
    release: createEventSource(`${name}.release`),
    change: createEventSource<bool>(`${name}.change`),
    longPress: createEventSource(`${name}.longPress`),
  };
}

function elapsedMs(now: u32, since: u32): u32 {
  return (now - since) >>> 0;
}

export class Button implements HalDevice {
  readonly press: EventSource;
  readonly release: EventSource;
  readonly change: EventSource<bool>;
  readonly longPress: EventSource;
  readonly #pin: Pin<number, "gpio">;
  readonly #options: Required<ButtonOptions>;
  readonly #emitters: ButtonEmitters;
  #unsubscribe: (() => void) | undefined;
  #pressed = false;
  #hasEvent = false;
  #lastEventMs: u32 = 0;
  #generation = 0;

  constructor(pin: Pin<number, "gpio">, options: ButtonOptions = {}) {
    this.#pin = pin;
    this.#options = resolveOptions(options);
    this.#emitters = createEmitters(pin.name);
    this.press = this.#emitters.press.source;
    this.release = this.#emitters.release.source;
    this.change = this.#emitters.change.source;
    this.longPress = this.#emitters.longPress.source;
  }

  attachHal(hal: Hal): void {
    const { gpio } = hal;
    gpio.configure(this.#pin, "input", this.#options.pull);
    this.#pressed = this.#isActive(gpio.read(this.#pin));
    this.#hasEvent = false;
    this.#unsubscribe = gpio
      .edge(this.#pin, "both")
      .subscribe(async (level) => this.#onEdge(hal, level));
  }

  detachHal(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#generation += 1;
  }

  isPressed(): bool {
    return this.#pressed;
  }

  #isActive(level: bool): bool {
    return level !== this.#options.activeLow;
  }

  async #onEdge(hal: Hal, level: bool): Promise<void> {
    const sinceLastEvent = elapsedMs(hal.clock.nowMs(), this.#lastEventMs);
    if (!this.#hasEvent || sinceLastEvent >= this.#options.debounceMs) {
      await this.#setPressed(hal, this.#isActive(level));
    }
  }

  async #setPressed(hal: Hal, pressed: bool): Promise<void> {
    if (pressed === this.#pressed) {
      return;
    }
    this.#pressed = pressed;
    this.#hasEvent = true;
    this.#lastEventMs = hal.clock.nowMs();
    this.#generation += 1;
    void this.#resample(hal, this.#generation);
    if (pressed) {
      void this.#detectLongPress(hal, this.#generation);
    }
    const { press, release, change } = this.#emitters;
    await Promise.all([(pressed ? press : release).emit(), change.emit(pressed)]);
  }

  /** Recovers a real edge that fell inside the debounce window and was ignored as a bounce. */
  async #resample(hal: Hal, generation: number): Promise<void> {
    await hal.clock.sleep(ms(this.#options.debounceMs));
    if (generation === this.#generation) {
      await this.#setPressed(hal, this.#isActive(hal.gpio.read(this.#pin)));
    }
  }

  async #detectLongPress(hal: Hal, generation: number): Promise<void> {
    await hal.clock.sleep(ms(this.#options.longPressMs));
    if (generation === this.#generation) {
      await this.#emitters.longPress.emit();
    }
  }
}
