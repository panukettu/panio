import type { VirtualSpiDevice } from "../types.ts";
import { requireFinite } from "./registers.ts";

const FULL_SCALE = 4095;
const START = 0x80;
/** The converter stays on after the conversion, which disables PENIRQ. */
const PD0 = 0x01;

const Y = 1;
const Z1 = 3;
const Z2 = 4;
const X = 5;

export interface VirtualXPT2046Options {
  /** Drives the pin that PENIRQ is wired to. */
  readonly setIrq?: (high: boolean) => void;
}

interface Touch {
  readonly rawX: number;
  readonly rawY: number;
  readonly pressure: number;
}

function clamp(name: string, value: number, max: number): number {
  return Math.min(max, Math.max(0, Math.round(requireFinite(name, value))));
}

export class VirtualXPT2046 implements VirtualSpiDevice {
  readonly kind = "xpt2046";
  readonly #setIrq: ((high: boolean) => void) | undefined;
  #touch: Touch | undefined;
  #isIrqEnabled = true;

  constructor({ setIrq }: VirtualXPT2046Options = {}) {
    this.#setIrq = setIrq;
    this.#driveIrq();
  }

  /** `pressure` is `Z1 + 4095 - Z2`, 0 to 8190. */
  setTouch(rawX: number, rawY: number, pressure: number): void {
    this.#touch = {
      rawX: clamp("rawX", rawX, FULL_SCALE),
      rawY: clamp("rawY", rawY, FULL_SCALE),
      pressure: clamp("pressure", pressure, 2 * FULL_SCALE),
    };
    this.#driveIrq();
  }

  release(): void {
    this.#touch = undefined;
    this.#driveIrq();
  }

  snapshot() {
    const { rawX, rawY, pressure } = this.#touch ?? { rawX: 0, rawY: 0, pressure: 0 };
    return { kind: this.kind, touched: this.#touch !== undefined, rawX, rawY, pressure } as const;
  }

  /** Each result follows its command after one clock cycle. */
  transfer(data: Uint8Array, into: Uint8Array): void {
    into.fill(0);
    for (const [index, command] of data.entries()) {
      if ((command & START) !== 0) {
        this.#writeSample(into, index + 1, (command >> 4) & 7);
        this.#isIrqEnabled = (command & PD0) === 0;
      }
    }
    this.#driveIrq();
  }

  #writeSample(into: Uint8Array, offset: number, channel: number): void {
    if (offset >= into.length) {
      return;
    }
    const result = this.#convert(channel) << 3;
    into[offset] = result >> 8;
    if (offset + 1 < into.length) {
      into[offset + 1] = result & 0xff;
    }
  }

  #convert(channel: number): number {
    const { rawX, rawY, pressure } = this.#touch ?? { rawX: 0, rawY: FULL_SCALE, pressure: 0 };
    const z1 = pressure >> 1;
    const values = new Map([
      [X, rawX],
      [Y, rawY],
      [Z1, z1],
      [Z2, FULL_SCALE - (pressure - z1)],
    ]);
    return values.get(channel) ?? 0;
  }

  #driveIrq(): void {
    this.#setIrq?.(this.#touch === undefined || !this.#isIrqEnabled);
  }
}
