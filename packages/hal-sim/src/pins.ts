import type { BoardManifest } from "@panio/boards";
import {
  type BusKind,
  type EventEmitter,
  type GpioEdge,
  type GpioPull,
  type bool,
  createEventSource,
} from "@panio/hal";

import type { EmitEvent, PinHandle, PinSnapshot, PinState } from "./types.ts";

const POWER_ON: PinState = {
  mode: "unset",
  pull: "none",
  outputHigh: false,
  external: undefined,
  pulse: undefined,
  pwm: undefined,
  rgbLevel: undefined,
  adcValue: 0,
};

function outputLevel({ outputHigh, pwm, rgbLevel }: PinState): boolean {
  return (rgbLevel ?? pwm?.dutyU16 ?? Number(outputHigh)) > 0;
}

function inputLevel({ pull, external, pulse }: PinState): boolean {
  return pulse?.high ?? external ?? pull === "up";
}

function levelOf(pin: PinState): boolean {
  if (pin.mode === "neopixel") {
    return false;
  }
  return pin.mode === "output" || pin.mode === "pwm" ? outputLevel(pin) : inputLevel(pin);
}

/** State of every pin by id. `update` is the only way to change it, so no change goes unreported. */
export class PinBank {
  readonly #boardId: string;
  readonly #names: ReadonlyMap<number, string>;
  readonly #states: Map<number, PinState>;
  readonly #edges = new Map<string, EventEmitter<bool>>();
  readonly #emit: EmitEvent;
  #lastLowOutputPinId: number | undefined;

  constructor({ id, pins }: BoardManifest, emit: EmitEvent) {
    this.#boardId = id;
    this.#names = new Map(pins.map((pin) => [pin.id, pin.name]));
    this.#states = new Map(pins.map((pin) => [pin.id, POWER_ON]));
    this.#emit = emit;
  }

  state(id: number): PinState {
    const state = this.#states.get(id);
    if (state === undefined) {
      throw new RangeError(`${this.#boardId} has no pin ${id}`);
    }
    return state;
  }

  /** The output the app drove low last, unless it is high or no output any more. */
  get lastLowOutputPinId(): number | undefined {
    return this.#lastLowOutputPinId;
  }

  trackOutput(id: number, high: boolean): void {
    if (!high) {
      this.#lastLowOutputPinId = id;
    } else if (id === this.#lastLowOutputPinId) {
      this.#lastLowOutputPinId = undefined;
    }
  }

  name(id: number): string {
    return this.#names.get(id) ?? String(id);
  }

  level(id: number): boolean {
    return levelOf(this.state(id));
  }

  update(id: number, change: Partial<PinState>): void {
    const before = this.state(id);
    const after = { ...before, ...change };
    this.#states.set(id, after);
    const { mode, pull } = after;
    if (mode !== "output" && id === this.#lastLowOutputPinId) {
      this.#lastLowOutputPinId = undefined;
    }
    const level = levelOf(after);
    const levelChanged = level !== levelOf(before);
    if (levelChanged || mode !== before.mode || pull !== before.pull) {
      this.#emit({ type: "pin_change", pinId: id, pinName: this.name(id), mode, pull, level });
    }
    if (levelChanged) {
      this.#fireEdges(id, level);
    }
  }

  /** A bus takes its pins over from GPIO, PWM and the on-board RGB LED. */
  claimForBus(kind: BusKind, pull: GpioPull, pins: readonly (PinHandle | undefined)[]): void {
    for (const pin of pins) {
      if (pin !== undefined) {
        this.update(pin.id, { mode: kind, pull, pwm: undefined, rgbLevel: undefined });
      }
    }
  }

  edge(id: number, edge: GpioEdge): EventEmitter<bool> {
    const key = `${this.name(id)}.${edge}`;
    const emitter = this.#edges.get(key) ?? createEventSource<bool>(key);
    this.#edges.set(key, emitter);
    return emitter;
  }

  snapshot(): readonly PinSnapshot[] {
    return [...this.#states].map(([id, state]) => ({
      id,
      name: this.name(id),
      mode: state.mode,
      pull: state.pull,
      level: levelOf(state),
      pwmDuty: state.pwm?.duty ?? null,
      pwmHz: state.pwm?.hz ?? null,
      adcValue: state.adcValue,
    }));
  }

  #fireEdges(id: number, level: boolean): void {
    void this.edge(id, level ? "rise" : "fall").emit(level);
    void this.edge(id, "both").emit(level);
  }
}
