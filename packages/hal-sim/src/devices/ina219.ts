import { asI16 } from "@0xp/panio/hal";

import type { PowerReading, VirtualI2cOptions } from "../types.ts";
import { WordRegisters } from "./registers.ts";

export interface VirtualINA219Options extends VirtualI2cOptions {
  readonly shuntOhms?: number;
}

export class VirtualINA219 extends WordRegisters {
  readonly kind = "ina219";
  protected readonly configRegister = 0;
  readonly #shuntOhms: number;
  #config = 0x39_9f;
  #power: PowerReading = { busVolts: 0, currentAmps: 0 };

  constructor({ address = 0x40, shuntOhms = 0.1 }: VirtualINA219Options = {}) {
    super(address);
    this.#shuntOhms = shuntOhms;
  }

  setPower(busVolts: number, currentAmps: number): void {
    this.#power = { busVolts, currentAmps };
    this.report();
  }

  state() {
    return { kind: this.kind, ...this.#power } as const;
  }

  protected configure(config: number): void {
    this.#config = config;
  }

  protected word(register: number): number {
    const { busVolts, currentAmps } = this.#power;
    if (register === 1) {
      return asI16(Math.round(currentAmps * this.#shuntOhms * 100_000));
    }
    if (register === 2) {
      const counts = Math.min(8191, Math.max(0, Math.round(busVolts / 0.004)));
      return (counts << 3) | 2;
    }
    return register === 0 ? this.#config : 0;
  }
}
