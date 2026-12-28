import {
  type GpioHal,
  type HalError,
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

import type { VirtualClock } from "./clock.ts";
import type { PinBank } from "./pins.ts";

type Completion = Result<void, HalError>;

interface Motion {
  readonly direction: number;
  readonly minUs: number;
  readonly acceleration: number;
  readonly accelSteps: number;
  readonly triangular: boolean;
  readonly resolve: (result: Completion) => void;
  done: number;
  remaining: number;
  lastUs: number;
}

interface Axis {
  readonly pins: StepperConfig;
  position: i32;
  motion: Motion | undefined;
  pulseToken: number;
  pulseActive: boolean;
}

function validPins(bank: PinBank, { stepPin, dirPin, enablePin }: StepperConfig): boolean {
  const enable = enablePin?.id;
  if (stepPin.id === dirPin.id || enable === stepPin.id || enable === dirPin.id) {
    return false;
  }
  try {
    bank.requireMode(stepPin.id, "output");
    bank.requireMode(dirPin.id, "output");
    if (enable !== undefined) {
      bank.requireMode(enable, "output");
    }
    return true;
  } catch (error) {
    if (error instanceof RangeError) {
      return false;
    }
    throw error;
  }
}

function validMotion(delta: number, speed: number, accel: number): boolean {
  return (
    (delta | 0) === delta &&
    Number.isInteger(speed) &&
    speed >= 1 &&
    speed <= 100_000 &&
    accel >>> 0 === accel
  );
}

function plan(
  delta: number,
  speed: number,
  acceleration: number,
  resolve: Motion["resolve"],
): Motion {
  const remaining = Math.abs(delta);
  const half = Math.floor(remaining / 2);
  const ramp = acceleration && half ? Math.max(1, Math.floor(speed ** 2 / (2 * acceleration))) : 0;
  return {
    direction: Math.sign(delta),
    minUs: Math.round(1_000_000 / speed),
    acceleration,
    accelSteps: Math.min(half, ramp),
    triangular: ramp > half,
    resolve,
    done: 0,
    remaining,
    lastUs: 0,
  };
}

// The kth interval is t(k) - t(k-1) for t(k) = sqrt(2k/a), mirrored when braking.
function delayUs({ done, remaining, minUs, acceleration, accelSteps, triangular }: Motion): number {
  const k = Math.min(done + 1, remaining);
  if (!triangular && k > accelSteps) {
    return minUs;
  }
  const interval = (1_000_000 * Math.sqrt(2 / acceleration)) / (Math.sqrt(k) + Math.sqrt(k - 1));
  return Math.max(minUs, Math.min(1_000_000, Math.round(interval)));
}

export class VirtualStepper implements StepperHal {
  readonly #clock: VirtualClock;
  readonly #gpio: GpioHal;
  readonly #bank: PinBank;
  readonly #axes = new Map<u8, Axis>();

  constructor(clock: VirtualClock, gpio: GpioHal, bank: PinBank) {
    this.#clock = clock;
    this.#gpio = gpio;
    this.#bank = bank;
  }

  configure(slot: u8, pins: StepperConfig): Completion {
    if (!Number.isInteger(slot) || slot < 0 || slot >= 4 || !validPins(this.#bank, pins)) {
      return err("invalid");
    }
    const previous = this.#axes.get(slot);
    if (previous?.motion) {
      return err("busy");
    }
    if (previous) {
      this.#clearPulse(previous);
    }
    this.#configureOutputs(pins);
    this.#axes.set(slot, {
      pins,
      position: 0,
      motion: undefined,
      pulseToken: 0,
      pulseActive: false,
    });
    return ok(undefined);
  }

  #configureOutputs({ stepPin, dirPin, enablePin, invertEnable }: StepperConfig): void {
    this.#gpio.configure(stepPin, "output");
    this.#gpio.configure(dirPin, "output");
    if (enablePin) {
      this.#gpio.configure(enablePin, "output");
      this.#gpio.write(enablePin, invertEnable);
    }
  }

  setEnabled(slot: u8, enabled: bool): void {
    const pins = this.#axes.get(slot)?.pins;
    if (pins?.enablePin) {
      this.#gpio.write(pins.enablePin, enabled !== pins.invertEnable);
    }
  }

  position(slot: u8): i32 {
    return this.#axes.get(slot)?.position ?? 0;
  }

  setPosition(slot: u8, position: i32): void {
    const axis = this.#axes.get(slot);
    if (axis) {
      axis.position = position | 0;
    }
  }

  async move(slot: u8, delta: i32, speed: u32, accel: u32): Promise<Completion> {
    const axis = this.#axes.get(slot);
    if (axis?.motion) {
      return err("busy");
    }
    if (!axis || !validMotion(delta, speed, accel)) {
      return err("invalid");
    }
    if (!delta) {
      return ok(undefined);
    }
    return new Promise((resolve) => {
      this.#arm(axis, plan(delta, speed, accel, resolve));
      this.#gpio.write(axis.pins.dirPin, delta > 0 !== axis.pins.invertDir);
    });
  }

  stop(slot: u8, smooth: bool): void {
    const axis = this.#axes.get(slot);
    const motion = axis?.motion;
    if (!axis || !motion) {
      return;
    }
    const { done, accelSteps, remaining, lastUs } = motion;
    if (!smooth || !done || !accelSteps) {
      this.#complete(axis, motion);
    } else if (remaining > accelSteps) {
      const elapsed = (this.#clock.hal.nowUs() - lastUs) >>> 0;
      this.#arm(axis, { ...motion, remaining: Math.min(done, accelSteps) }, elapsed);
    }
  }

  #clearPulse(axis: Axis): void {
    if (!axis.pulseActive) {
      return;
    }
    axis.pulseActive = false;
    axis.pulseToken += 1;
    this.#gpio.write(axis.pins.stepPin, false);
  }

  #complete(axis: Axis, motion: Motion): void {
    axis.motion = undefined;
    this.#clearPulse(axis);
    motion.resolve(ok(undefined));
  }

  #arm(axis: Axis, motion: Motion, elapsed = 0): void {
    axis.motion = motion;
    this.#clock.schedule(delayUs(motion) - elapsed, () => this.#pulse(axis, motion));
  }

  #pulse(axis: Axis, motion: Motion): void {
    if (axis.motion !== motion) {
      return;
    }
    motion.done += 1;
    motion.remaining -= 1;
    motion.lastUs = this.#clock.hal.nowUs();
    axis.position = (axis.position + motion.direction) | 0;
    if (motion.remaining) {
      this.#arm(axis, motion);
    }
    const token = axis.pulseToken;
    axis.pulseActive = true;
    this.#gpio.write(axis.pins.stepPin, true);
    this.#clock.schedule(2, () => {
      if (axis.pulseToken !== token) {
        return;
      }
      if (axis.motion === motion && !motion.remaining) {
        this.#complete(axis, motion);
      } else {
        this.#clearPulse(axis);
      }
    });
  }
}
