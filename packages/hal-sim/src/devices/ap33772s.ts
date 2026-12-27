import type { VirtualI2cDevice, VirtualI2cOptions } from "../types.ts";
import { requireFinite } from "./registers.ts";

interface Telemetry {
  readonly voltageMv: number;
  readonly currentMa: number;
  readonly tempC: number;
}

export interface VirtualAP33772SOptions extends VirtualI2cOptions, Partial<Telemetry> {
  /** Raw SRCPDO words including DETECT, with zeroes for unused slots. */
  readonly pdos?: readonly number[];
  readonly busyPolls?: number;
  readonly result?: 0 | 1 | 2 | 3 | 4;
}

function sample(value: number): number {
  return Math.min(255, Math.max(0, Math.round(requireFinite("ADC", value))));
}

export class VirtualAP33772S implements VirtualI2cDevice {
  readonly kind = "ap33772s";
  readonly address: number;
  readonly #busyPolls: number;
  readonly #result: number | undefined;
  readonly #adc = new Uint8Array(3);
  readonly #pdos = new DataView(new ArrayBuffer(26));
  #pointer = 0;
  #status = 2;
  #remaining = 0;
  #response = 1;
  #voltage = 0;
  lastRequest = 0;

  constructor({
    address = 0x52,
    pdos = [0x80_32],
    busyPolls = 0,
    result,
    voltageMv = 5000,
    currentMa = 0,
    tempC = 25,
  }: VirtualAP33772SOptions = {}) {
    this.address = address;
    this.#busyPolls = busyPolls;
    this.#result = result;
    this.setPdos(pdos);
    this.setReading({ voltageMv, currentMa, tempC });
  }

  setReading({ voltageMv, currentMa, tempC }: Partial<Telemetry>): void {
    if (voltageMv !== undefined) {
      this.#adc[0] = sample(voltageMv / 80);
    }
    if (currentMa !== undefined) {
      this.#adc[1] = sample(currentMa / 24);
    }
    if (tempC !== undefined) {
      this.#adc[2] = sample(tempC);
    }
  }

  setPdos(pdos: readonly number[]): void {
    if (pdos.length > 13) {
      throw new RangeError("At most 13 source PDOs");
    }
    for (let i = 0; i < 13; i += 1) {
      this.#pdos.setUint16(i * 2, pdos[i] ?? 0, true);
    }
    this.#status |= 4;
  }

  write(data: Uint8Array): void {
    const [reg = 0, lo = 0, hi = 0] = data;
    this.#pointer = reg;
    if (reg === 0x31 && data.length === 3) {
      this.lastRequest = (hi << 8) | lo;
      this.#request(hi >> 4, lo);
    }
  }

  #pdo(index: number): number {
    return index >= 1 && index <= 13 ? this.#pdos.getUint16((index - 1) * 2, true) : 0;
  }

  #request(index: number, voltage: number): void {
    const pdo = this.#pdo(index);
    const max = pdo & 255;
    const programmable = (pdo & 0x40_00) !== 0;
    const valid = (pdo & 0x80_00) !== 0 && voltage <= max && voltage > 0 === programmable;
    this.#voltage = (voltage || max) * (index < 8 ? 100 : 200);
    this.#response = this.#result ?? (valid ? 1 : 2);
    this.#remaining = this.#busyPolls;
    this.#status &= ~2;
  }

  #poll(): number {
    if (this.#remaining > 0) {
      this.#remaining -= 1;
      return 0;
    }
    if (this.#response !== 0) {
      this.#status |= 2;
    }
    if (this.#response === 1 && this.#voltage > 0) {
      this.setReading({ voltageMv: this.#voltage });
    }
    return this.#response;
  }

  read(into: Uint8Array): void {
    into.fill(0);
    if (this.#pointer === 1) {
      into[0] = this.#status;
      this.#status = 0;
    } else if (this.#pointer === 0x33) {
      into[0] = this.#poll();
    } else if (this.#pointer === 0x20) {
      into.set(new Uint8Array(this.#pdos.buffer).subarray(0, into.length));
    } else if (this.#pointer >= 0x11 && this.#pointer <= 0x13) {
      const start = this.#pointer - 0x11;
      into.set(this.#adc.subarray(start, start + into.length));
    }
  }
}
