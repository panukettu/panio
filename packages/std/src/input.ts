import {
  type EventEmitter,
  type GpioPull,
  type i32,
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
    this.detachHal();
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
    void this.#settle(hal, this.#generation);
    const { press, release, change } = this.#emitters;
    await Promise.all([(pressed ? press : release).emit(), change.emit(pressed)]);
  }

  /** Recovers a real edge that fell inside the debounce window and was ignored as a bounce. */
  async #settle(hal: Hal, generation: number): Promise<void> {
    await this.#wait(hal, this.#options.debounceMs);
    if (generation !== this.#generation) {
      return;
    }
    const pressed = this.#isActive(hal.gpio.read(this.#pin));
    if (pressed !== this.#pressed) {
      await this.#setPressed(hal, pressed);
      return;
    }
    if (pressed) {
      await this.#detectLongPress(hal, generation);
    }
  }

  async #detectLongPress(hal: Hal, generation: number): Promise<void> {
    await this.#wait(hal, this.#options.longPressMs);
    if (generation === this.#generation) {
      await this.#emitters.longPress.emit();
    }
  }

  async #wait(hal: Hal, totalMs: number): Promise<void> {
    const remaining = totalMs - elapsedMs(hal.clock.nowMs(), this.#lastEventMs);
    await hal.clock.sleep(ms(remaining > 0 ? remaining : 1));
  }
}

export interface RotaryEncoderOptions {
  readonly pull?: GpioPull;
  readonly stepsPerDetent?: number;
  readonly reversed?: boolean;
}

const TRANSITIONS = [0, -1, 1, 0, 1, 0, 0, -1, -1, 0, 0, 1, 0, 1, -1, 0] as const;

export class RotaryEncoder implements HalDevice {
  readonly turn: EventSource<i32>;
  readonly #turn: EventEmitter<i32>;
  readonly #a: Pin<number, "gpio">;
  readonly #b: Pin<number, "gpio">;
  readonly #options: Required<RotaryEncoderOptions>;
  #unsubscribeA: (() => void) | undefined;
  #unsubscribeB: (() => void) | undefined;
  #state = 0;
  #steps = 0;
  #position: i32 = 0;

  constructor(a: Pin<number, "gpio">, b: Pin<number, "gpio">, options: RotaryEncoderOptions = {}) {
    const { pull = "up", stepsPerDetent = 4, reversed = false } = options;
    this.#a = a;
    this.#b = b;
    this.#options = { pull, stepsPerDetent, reversed };
    this.#turn = createEventSource<i32>(`${a.name}.${b.name}.turn`);
    this.turn = this.#turn.source;
  }

  attachHal({ gpio }: Hal): void {
    this.detachHal();
    gpio.configure(this.#a, "input", this.#options.pull);
    gpio.configure(this.#b, "input", this.#options.pull);
    this.#state = (Number(gpio.read(this.#a)) << 1) | Number(gpio.read(this.#b));
    this.#steps = 0;
    this.#unsubscribeA = gpio
      .edge(this.#a, "both")
      .subscribe(async (level) => this.#edge(2, level));
    this.#unsubscribeB = gpio
      .edge(this.#b, "both")
      .subscribe(async (level) => this.#edge(1, level));
  }

  detachHal(): void {
    this.#unsubscribeA?.();
    this.#unsubscribeB?.();
    this.#unsubscribeA = undefined;
    this.#unsubscribeB = undefined;
  }

  position(): i32 {
    return this.#position;
  }

  reset(): void {
    this.#steps = 0;
    this.#position = 0;
  }

  async #edge(mask: number, level: bool): Promise<void> {
    const next = level ? this.#state | mask : this.#state & ~mask;
    this.#steps += TRANSITIONS[(this.#state << 2) | next] ?? 0;
    this.#state = next;
    if (Math.abs(this.#steps) >= this.#options.stepsPerDetent) {
      const direction = this.#steps > 0 ? 1 : -1;
      const delta = this.#options.reversed ? -direction : direction;
      this.#steps = 0;
      this.#position += delta;
      await this.#turn.emit(delta);
    }
  }
}
