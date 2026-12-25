import type { ClockHal } from "@0xp/panio/hal";

import type { Alarm, ClockOptions, ClockState } from "./types.ts";

const TICK_MS = 4;

/** Lets everything that the last alarm woke run until it waits again. */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function requireSpeed(speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0) {
    throw new RangeError(`clock speed must be a positive number, got ${speed}`);
  }
  return speed;
}

/** Virtual time in µs. Only `advanceUs` and, in realtime mode, one host interval move it. */
export class VirtualClock {
  readonly hal: ClockHal;
  readonly #mode: ClockOptions["mode"];
  #speed: number;
  #paused = false;
  #disposed = false;
  #nowUs = 0;
  #targetUs = 0;
  /** Sorted by time; alarms of the same time keep their order. */
  #alarms: Alarm[] = [];
  #pumping: Promise<void> | undefined;
  #interval: Timer | undefined;
  #lastTickMs = 0;

  constructor({ mode, speed }: ClockOptions) {
    this.#mode = mode;
    this.#speed = requireSpeed(speed);
    this.hal = {
      nowMs: () => Math.floor(this.#nowUs / 1000) >>> 0,
      nowUs: () => this.#nowUs >>> 0,
      sleep: async (duration) => this.#sleep(duration.us),
    };
    this.#startTicking();
  }

  state(): ClockState {
    return { mode: this.#mode, paused: this.#paused, speed: this.#speed };
  }

  /** At least 1 µs away, so that a zero sleep in a loop cannot stop time. */
  schedule(delayUs: number, fire: () => void): void {
    if (this.#disposed) {
      return;
    }
    const atUs = this.#nowUs + Math.max(1, delayUs);
    const later = this.#alarms.findIndex((alarm) => alarm.atUs > atUs);
    this.#alarms.splice(later === -1 ? this.#alarms.length : later, 0, { atUs, fire });
  }

  /** Resolves once everything due by then has run. Also steps a paused clock. */
  async advanceUs(durationUs: number): Promise<void> {
    if (!Number.isFinite(durationUs) || durationUs < 0) {
      throw new RangeError(`cannot advance the clock by ${durationUs} µs`);
    }
    this.#targetUs += durationUs;
    this.#pumping ??= this.#pump();
    await this.#pumping;
  }

  /** Stops at once: the rest of a running advance is dropped. */
  pause(): void {
    this.#paused = true;
    this.#stopTicking();
  }

  resume(): void {
    if (this.#paused) {
      this.#paused = false;
      this.#startTicking();
    }
  }

  setSpeed(multiplier: number): void {
    const speed = requireSpeed(multiplier);
    if (this.#interval !== undefined) {
      this.#tick();
    }
    this.#speed = speed;
  }

  /** Pending sleeps never settle: `@0xp/panio/std` timers do not handle rejections. */
  dispose(): void {
    this.#disposed = true;
    this.#stopTicking();
    this.#alarms = [];
  }

  async #sleep(durationUs: number): Promise<void> {
    await new Promise<void>((resolve) => {
      this.schedule(durationUs, resolve);
    });
  }

  #startTicking(): void {
    if (this.#mode === "realtime" && !this.#disposed) {
      this.#lastTickMs = performance.now();
      this.#interval = setInterval(() => this.#tick(), TICK_MS);
    }
  }

  #stopTicking(): void {
    clearInterval(this.#interval);
    this.#interval = undefined;
    this.#targetUs = this.#nowUs;
  }

  #tick(): void {
    const nowMs = performance.now();
    const elapsedUs = (nowMs - this.#lastTickMs) * 1000;
    this.#lastTickMs = nowMs;
    void this.advanceUs(elapsedUs * this.#speed);
  }

  async #pump(): Promise<void> {
    await settle();
    for (let alarm = this.#takeDue(); alarm; alarm = this.#takeDue()) {
      this.#nowUs = alarm.atUs;
      alarm.fire();
      await settle();
    }
    this.#nowUs = this.#targetUs;
    this.#pumping = undefined;
  }

  #takeDue(): Alarm | undefined {
    const [next] = this.#alarms;
    return next !== undefined && next.atUs <= this.#targetUs ? this.#alarms.shift() : undefined;
  }
}
