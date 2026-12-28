import {
  type BusKind,
  type EventEmitter,
  type GpioEdge,
  type GpioMode,
  type GpioPull,
  type PinDefinition,
  type bool,
  createEventSource,
} from "@0xp/panio/hal";

import type { BoardManifest } from "#boards";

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
  readonly #pins: ReadonlyMap<number, PinDefinition>;
  readonly #powerHoldPin: number | undefined;
  readonly #states: Map<number, PinState>;
  readonly #edges = new Map<string, EventEmitter<bool>>();
  readonly #emit: EmitEvent;
  #lastLowOutputPinId: number | undefined;

  constructor({ id, pins, powerHoldPin }: BoardManifest, emit: EmitEvent) {
    this.#boardId = id;
    this.#pins = new Map(pins.map((pin) => [pin.id, pin]));
    this.#powerHoldPin = powerHoldPin;
    this.#states = new Map(pins.map((pin) => [pin.id, POWER_ON]));
    this.#emit = emit;
    if (powerHoldPin !== undefined) {
      this.update(powerHoldPin, { mode: "output", outputHigh: true });
    }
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
    return this.#pins.get(id)?.name ?? String(id);
  }

  requireMode(id: number, mode: GpioMode, pull: GpioPull = "none"): void {
    const pin = this.#pins.get(id);
    if (!pin) {
      throw new RangeError(`${this.#boardId} has no pin ${id}`);
    }
    if (id === this.#powerHoldPin) {
      throw new RangeError(`${pin.name} of ${this.#boardId} is reserved for power hold`);
    }
    if (mode === "output" && pin.inputOnly) {
      throw new RangeError(`${pin.name} of ${this.#boardId} is input-only`);
    }
    if (pull !== "none" && pin.noPull) {
      throw new RangeError(
        `${pin.name} of ${this.#boardId} has no internal pull-${pull}; use an external resistor`,
      );
    }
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
  claimForBus(
    kind: BusKind,
    pull: GpioPull,
    outputs: readonly (PinHandle | undefined)[],
    input?: PinHandle,
  ): void {
    const pins = outputs.filter((pin) => pin !== undefined);
    for (const { id } of pins) {
      this.requireMode(id, "output", pull);
    }
    if (input) {
      this.requireMode(input.id, "input");
      pins.push(input);
    }
    for (const { id } of pins) {
      const bias = this.#pins.get(id)?.noPull ? "none" : pull;
      this.update(id, { mode: kind, pull: bias, pwm: undefined, rgbLevel: undefined });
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
