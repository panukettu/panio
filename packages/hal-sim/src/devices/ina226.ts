import { asI16 } from "@0xp/panio/hal";

import type { PowerReading, VirtualI2cOptions } from "../types.ts";
import { WordRegisters, requireFinite } from "./registers.ts";

const CONFIG = 0x00;
const RESET = 0x80_00;
const MODE = 0x07;
const CONTINUOUS = 0x04;

const POWER_ON = 0x41_27;
const ASLEEP = 0x41_20;
const IDS: ReadonlyMap<number, number> = new Map([
  [0xfe, 0x54_49],
  [0xff, 0x22_60],
]);

export const MEASURES_SHUNT = 0x01;
export const MEASURES_BUS = 0x02;

interface PowerMonitorChip {
  readonly address: number;
  readonly powerOnConfig: number;
  /** Constant words, such as the chip IDs. */
  readonly ids: ReadonlyMap<number, number>;
}

/** Results change only while the mode measures them. */
export abstract class PowerMonitor extends WordRegisters {
  protected readonly configRegister = CONFIG;
  protected words: Map<number, number>;
  protected config: number;
  readonly #ids: ReadonlyMap<number, number>;
  readonly #powerOnConfig: number;

  constructor({ address, powerOnConfig, ids }: PowerMonitorChip) {
    super(address);
    this.words = new Map(ids);
    this.config = powerOnConfig;
    this.#ids = ids;
    this.#powerOnConfig = powerOnConfig;
  }

  protected word(register: number): number {
    return register === CONFIG ? this.config : (this.words.get(register) ?? 0);
  }

  protected configure(config: number): void {
    const isReset = (config & RESET) !== 0;
    if (isReset) {
      this.words = new Map(this.#ids);
    }
    this.config = isReset ? this.#powerOnConfig : config;
    this.measure(this.config & MODE);
  }

  /** To be called when an input changes. Triggered modes keep the result of their last trigger. */
  protected refresh(): void {
    if ((this.config & CONTINUOUS) !== 0) {
      this.measure(this.config & MODE);
    }
    this.report();
  }

  protected abstract measure(mode: number): void;
}

export function requireShunt(ohms: number): number {
  if (!Number.isFinite(ohms) || ohms <= 0) {
    throw new RangeError(`a shunt must have more than 0 ohms, not ${ohms}`);
  }
  return ohms;
}

interface ShuntReading extends PowerReading {
  readonly shuntVolts: number;
}

export interface VirtualINA226Options extends VirtualI2cOptions {
  readonly shuntOhms?: number;
  /** An INA231 has no ID registers and, as the B variant, sleeps until it is configured. */
  readonly chip?: "ina226" | "ina231";
}

export class VirtualINA226 extends PowerMonitor {
  readonly kind = "ina226";
  readonly #shuntOhms: number;
  #power: ShuntReading = { busVolts: 0, currentAmps: 0, shuntVolts: 0 };

  constructor({ address = 0x40, shuntOhms = 0.1, chip = "ina226" }: VirtualINA226Options = {}) {
    const isIna226 = chip === "ina226";
    super({
      address,
      powerOnConfig: isIna226 ? POWER_ON : ASLEEP,
      ids: isIna226 ? IDS : new Map(),
    });
    this.#shuntOhms = requireShunt(shuntOhms);
  }

  setBusVolts(busVolts: number): void {
    this.#measureInput({ ...this.#power, busVolts });
  }

  setShuntVolts(shuntVolts: number): void {
    const currentAmps = shuntVolts / this.#shuntOhms;
    this.#measureInput({ ...this.#power, currentAmps, shuntVolts });
  }

  setPower(busVolts: number, currentAmps: number): void {
    const shuntVolts = currentAmps * this.#shuntOhms;
    this.#measureInput({ busVolts, currentAmps, shuntVolts });
  }

  state() {
    return { kind: this.kind, ...this.#power } as const;
  }

  snapshot() {
    return this.state();
  }

  protected measure(mode: number): void {
    const { busVolts, shuntVolts } = this.#power;
    if ((mode & MEASURES_SHUNT) !== 0) {
      this.words.set(1, asI16(Math.round(shuntVolts / 2.5e-6)));
    }
    if ((mode & MEASURES_BUS) !== 0) {
      this.words.set(2, Math.max(0, asI16(Math.round(busVolts / 1.25e-3))));
    }
  }

  #measureInput({ busVolts, currentAmps, shuntVolts }: ShuntReading): void {
    this.#power = {
      busVolts: requireFinite("busVolts", busVolts),
      currentAmps: requireFinite("currentAmps", currentAmps),
      shuntVolts: requireFinite("shuntVolts", shuntVolts),
    };
    this.refresh();
  }
}
