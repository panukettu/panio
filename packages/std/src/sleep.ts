import {
  activeSleepHal,
  type Duration,
  type Pin,
  type WakeLevel,
  type WakeReason,
} from "@0xp/panio/hal";

export type { WakeLevel, WakeReason } from "@0xp/panio/hal";

export interface DeepSleepOptions {
  /** Rounded up to whole milliseconds. Zero disables timer wake. */
  readonly after?: Duration;
  readonly pin?: Pin<number, "gpio">;
  /** Defaults to high. */
  readonly level?: WakeLevel;
}

export function wakeReason(): WakeReason {
  return activeSleepHal?.wakeReason() ?? "power_on";
}

function sleepTimer(after?: Duration): number {
  const duration = after?.us ?? 0;
  const timerMs = Math.ceil(duration / 1000);
  if (!Number.isFinite(duration) || duration < 0 || timerMs > 0xff_ff_ff_ff) {
    throw new RangeError("Deep sleep duration must fit in an unsigned 32-bit millisecond timer");
  }
  return timerMs;
}

/** Waking starts a new boot. Without a timer or pin the board sleeps until reset. */
export function deepSleep({ after, pin, level = "high" }: DeepSleepOptions = {}): never {
  if (!activeSleepHal) {
    throw new Error("No board with deep sleep support");
  }
  return activeSleepHal.deepSleep({
    timerMs: sleepTimer(after),
    wakeLevel: level,
    ...(pin && { wakePin: pin }),
  });
}
