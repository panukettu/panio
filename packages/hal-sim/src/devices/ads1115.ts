import { asI16 } from "@0xp/panio/hal";

import type { VirtualI2cOptions } from "../types.ts";
import { WordRegisters } from "./registers.ts";

const PGA_VOLTS = [6.144, 4.096, 2.048, 1.024, 0.512, 0.256, 0.256, 0.256];
const OS = 0x80_00;

export class VirtualADS1115 extends WordRegisters {
  readonly kind = "ads1115";
  protected readonly configRegister = 1;
  readonly #voltages = [0, 0, 0, 0];
  #config = 0x85_83;
  #startedMs = 0;
  #sample = 0;

  constructor({ address = 0x48 }: VirtualI2cOptions = {}) {
    super(address);
  }

  setChannelVoltage(channel: number, volts: number): void {
    if (!Number.isInteger(channel) || channel < 0 || channel >= this.#voltages.length) {
      throw new RangeError(`invalid ADS1115 channel ${channel}`);
    }
    this.#voltages[channel] = volts;
    this.report();
  }

  state() {
    return { kind: this.kind, voltages: [...this.#voltages] } as const;
  }

  protected configure(config: number): void {
    this.#config = config;
    if ((config & OS) !== 0) {
      this.#config &= ~OS;
      this.#startedMs = this.host?.nowMs() ?? 0;
    }
  }

  protected word(register: number): number {
    const elapsed = ((this.host?.nowMs() ?? 8) - this.#startedMs) >>> 0;
    if ((this.#config & OS) === 0 && elapsed >= 8) {
      const range = PGA_VOLTS[(this.#config >> 9) & 7] ?? 0.256;
      const volts = this.#voltages[(this.#config >> 12) & 3] ?? 0;
      this.#sample = asI16(Math.round((volts / range) * 32_768));
      this.#config |= OS;
    }
    return register === this.configRegister ? this.#config : this.#sample;
  }
}
