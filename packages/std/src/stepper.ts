import {
  type Hal,
  type HalError,
  type Pin,
  type Result,
  type StepperConfig,
  type StepperHal,
  type bool,
  type i32,
  type u8,
  type u32,
  err,
  ok,
} from "@0xp/panio/hal";

import type { HalDevice } from "./types.ts";

export type StepperError = HalError;

export interface StepperMoveOptions {
  /** Steps per second, from 1 to 100000. */
  readonly maxSpeed?: u32;
  /** Steps per second squared. Zero selects constant speed. */
  readonly acceleration?: u32;
}

export interface StepperOptions extends StepperMoveOptions {
  readonly enable?: Pin<number, "gpio">;
  readonly invertDir?: bool;
  readonly invertEnable?: bool;
  readonly stepsPerRev?: u32;
}

const slots = new WeakMap<StepperHal, Set<u8>>();
const SLOT_IDS = [0, 1, 2, 3] as const;

function claim(hal: StepperHal, pins: StepperConfig): Result<u8, StepperError> {
  const used = slots.get(hal) ?? new Set<u8>();
  const slot = SLOT_IDS.find((id) => !used.has(id));
  if (slot === undefined) {
    return err("busy");
  }
  const result = hal.configure(slot, pins);
  if (!result.ok) {
    return result;
  }
  slots.set(hal, used.add(slot));
  return ok(slot);
}

export class Stepper implements HalDevice {
  readonly stepsPerRev: u32;
  readonly #config: StepperConfig;
  readonly #defaults: Required<StepperMoveOptions>;
  #hal: StepperHal | undefined;
  #slot: u8 = 0;
  #error: StepperError = "invalid";

  constructor(
    stepPin: Pin<number, "gpio">,
    dirPin: Pin<number, "gpio">,
    options: StepperOptions = {},
  ) {
    const { enable, invertDir = false, invertEnable = false, stepsPerRev = 200 } = options;
    const { maxSpeed = 1000, acceleration = 0 } = options;
    this.#config = {
      stepPin,
      dirPin,
      invertDir,
      invertEnable,
      ...(enable && { enablePin: enable }),
    };
    this.#defaults = { maxSpeed, acceleration };
    this.stepsPerRev = stepsPerRev;
  }

  attachHal({ stepper }: Hal): void {
    this.detachHal();
    if (!stepper) {
      return;
    }
    const result = claim(stepper, this.#config);
    if (!result.ok) {
      this.#error = result.error;
      return;
    }
    this.#slot = result.value;
    this.#hal = stepper;
  }

  detachHal(): void {
    if (this.#hal) {
      this.stop(false);
      this.disable();
      slots.get(this.#hal)?.delete(this.#slot);
      this.#hal = undefined;
    }
    this.#error = "invalid";
  }

  enable(): void {
    this.#hal?.setEnabled(this.#slot, true);
  }

  disable(): void {
    this.#hal?.setEnabled(this.#slot, false);
  }

  position(): i32 {
    return this.#hal?.position(this.#slot) ?? 0;
  }

  setPosition(pos: i32): void {
    this.#hal?.setPosition(this.#slot, pos);
  }

  async move(
    deltaSteps: i32,
    options: StepperMoveOptions = {},
  ): Promise<Result<void, StepperError>> {
    const { maxSpeed = this.#defaults.maxSpeed, acceleration = this.#defaults.acceleration } =
      options;
    return this.#hal?.move(this.#slot, deltaSteps, maxSpeed, acceleration) ?? err(this.#error);
  }

  async moveTo(target: i32, options?: StepperMoveOptions): Promise<Result<void, StepperError>> {
    if ((target | 0) !== target) {
      return err("invalid");
    }
    const delta = target - this.position();
    if ((delta | 0) !== delta || delta === -0x80_00_00_00) {
      return err("invalid");
    }
    return this.move(delta, options);
  }

  stop(smooth: bool = false): void {
    this.#hal?.stop(this.#slot, smooth);
  }
}
