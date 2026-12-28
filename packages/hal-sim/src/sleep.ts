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
  #reason: WakeReason = "power_on";
  #request?: SleepRequest;
  #sleeping = false;

  constructor(hardware: VirtualHardware) {
    this.#hardware = hardware;
    this.clock = {
      ...hardware.clock.hal,
      sleep: async (duration) => this.#waitForTick(duration.us),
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

  deepSleep({ timerMs, wakePin, wakeLevel }: SleepConfig): never {
    const { pins } = this.#hardware;
    if (wakePin) {
      pins.requireMode(wakePin.id, "input");
      pins.update(wakePin.id, { mode: "input" });
    }
    this.#stopRadios();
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

  #stopRadios(): void {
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
