import type { PowerReading, VirtualI2cOptions } from "../types.ts";
import { MEASURES_BUS, MEASURES_SHUNT, PowerMonitor, requireShunt } from "./ina226.ts";
import { requireFinite } from "./registers.ts";

const POWER_ON = 0x71_27;
const CHANNEL_1_ENABLED = 0x40_00;
const SHUNT_LSB_VOLTS = 40e-6;
const BUS_LSB_VOLTS = 8e-3;
const IDS: ReadonlyMap<number, number> = new Map([
  [0xfe, 0x54_49],
  [0xff, 0x32_20],
]);

export interface VirtualINA3221Options extends VirtualI2cOptions {
  /** Of channels 1, 2 and 3. */
  readonly shuntOhms?: readonly [number, number, number];
}

interface Channel extends PowerReading {
  readonly shuntOhms: number;
}

/** Signed 13-bit counts above three unused bits. */
function word(volts: number, lsbVolts: number): number {
  const counts = Math.round(volts / lsbVolts);
  return Math.min(0x0f_ff, Math.max(-0x10_00, counts)) << 3;
}

export class VirtualINA3221 extends PowerMonitor {
  readonly kind = "ina3221";
  readonly #channels: Channel[];

  constructor({ address = 0x40, shuntOhms = [0.1, 0.1, 0.1] }: VirtualINA3221Options = {}) {
    super({ address, powerOnConfig: POWER_ON, ids: IDS });
    this.#channels = shuntOhms.map((ohms) => ({
      shuntOhms: requireShunt(ohms),
      busVolts: 0,
      currentAmps: 0,
    }));
  }

  /** `channel` is 1, 2 or 3. Values left out stay as they are. */
  setChannel(channel: number, change: Partial<PowerReading>): void {
    const current = this.#channels[channel - 1];
    if (current === undefined) {
      throw new RangeError(`invalid INA3221 channel ${channel}`);
    }
    this.#channels[channel - 1] = {
      shuntOhms: current.shuntOhms,
      busVolts: requireFinite("busVolts", change.busVolts ?? current.busVolts),
      currentAmps: requireFinite("currentAmps", change.currentAmps ?? current.currentAmps),
    };
    this.refresh();
  }

  state() {
    const channels = this.#channels.map(({ busVolts, currentAmps }) => ({ busVolts, currentAmps }));
    return { kind: this.kind, channels } as const;
  }

  snapshot() {
    return this.state();
  }

  protected measure(mode: number): void {
    for (const [index, { shuntOhms, busVolts, currentAmps }] of this.#channels.entries()) {
      const isEnabled = (this.config & (CHANNEL_1_ENABLED >> index)) !== 0;
      if (isEnabled && (mode & MEASURES_SHUNT) !== 0) {
        this.words.set(1 + 2 * index, word(currentAmps * shuntOhms, SHUNT_LSB_VOLTS));
      }
      if (isEnabled && (mode & MEASURES_BUS) !== 0) {
        this.words.set(2 + 2 * index, word(busVolts, BUS_LSB_VOLTS));
      }
    }
  }
}
