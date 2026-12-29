import {
  activeSleepHal,
  bindSleepHal,
  type ClockHal,
  type SleepConfig,
  type SleepHal,
  type WakeReason,
} from "@0xp/panio/hal";

import type { VirtualHardware } from "./hal.ts";
import type { SleepRequest, SleepSnapshot } from "./types.ts";

/** The harness catches this at the end of a boot, then advances the clock or drives a pin. */
export class SimDeepSleepError extends Error {
  readonly request: SleepRequest;

  constructor(request: SleepRequest) {
    super("Board entered deep sleep");
    this.name = "SimDeepSleepError";
    this.request = request;
  }
}

export class VirtualSleep implements SleepHal {
  readonly clock: ClockHal;
  readonly #hardware: VirtualHardware;
  readonly #powerDown: () => void;
  #reason: WakeReason = "power_on";
  #request?: SleepRequest;
  #sleeping = false;

  /** `powerDown` runs at the start of every deep sleep. */
  constructor(hardware: VirtualHardware, powerDown: () => void) {
    this.#hardware = hardware;
    this.#powerDown = powerDown;
    this.clock = {
      ...hardware.clock.hal,
      sleep: async (duration) => this.#waitForTick(duration.us),
      settled: async () => this.#waitForSettled(),
    };
    hardware.events.subscribe((event) => {
      if (event.type === "pin_change") {
        this.#checkPin(event.pinId, event.level);
      }
    });
  }

  wakeReason(): WakeReason {
    return this.#reason;
  }

  /** Application timers belong to one boot. The external clock keeps running across resets. */
  async #waitForTick(delayUs: number): Promise<void> {
    const boot = this.#request;
    await new Promise<void>((resolve) => {
      if (this.#sleeping) {
        return;
      }
      this.#hardware.clock.schedule(delayUs, () => {
        if (boot === this.#request) {
          resolve();
        }
      });
    });
  }

  async #waitForSettled(): Promise<void> {
    const boot = this.#request;
    if (this.#sleeping) {
      await new Promise<void>(() => undefined);
    }
    await this.#hardware.clock.hal.settled();
    if (this.#sleeping || boot !== this.#request) {
      await new Promise<void>(() => undefined);
    }
  }

  deepSleep({ timerMs, wakePin, wakeLevel }: SleepConfig): never {
    const { pins } = this.#hardware;
    if (wakePin) {
      pins.requireMode(wakePin.id, "input");
      pins.update(wakePin.id, { mode: "input" });
    }
    this.#stopHardware();
    const request = { timerMs, wakeLevel, ...(wakePin && { wakePin: wakePin.id }) };
    this.#request = request;
    this.#sleeping = true;
    if (wakePin) {
      this.#checkPin(wakePin.id, pins.level(wakePin.id));
    }
    this.#armTimer(request);
    throw new SimDeepSleepError(request);
  }

  #armTimer(request: SleepRequest): void {
    if (!request.timerMs || !this.#sleeping) {
      return;
    }
    this.#hardware.clock.schedule(request.timerMs * 1000, () => {
      if (this.#request === request) {
        this.wake("timer");
      }
    });
  }

  #stopHardware(): void {
    this.#hardware.hal.persist?.flush?.();
    this.#powerDown();
    const { radios } = this.#hardware;
    radios.ble?.hal.stopAdvertising();
    radios.ble?.disconnect();
    radios.wifi?.drop();
    void radios.wifi?.hal.stopAp();
  }

  #checkPin(id: number, high: boolean): void {
    if (this.#request?.wakePin === id && high === (this.#request.wakeLevel === "high")) {
      this.wake("pin");
    }
  }

  wake(reason: WakeReason): void {
    if (!this.#sleeping) {
      return;
    }
    this.#sleeping = false;
    this.#reason = reason;
  }

  snapshot(): SleepSnapshot {
    return {
      sleeping: this.#sleeping,
      wakeReason: this.#reason,
      ...(this.#request && { request: this.#request }),
    };
  }

  dispose(): void {
    if (activeSleepHal === this) {
      bindSleepHal(undefined);
    }
  }
}
