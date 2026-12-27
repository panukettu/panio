import type { VirtualI2cOptions } from "../types.ts";
import { MagneticEncoder } from "./mt6701.ts";

const STATUS = 0x0b;
const RAW_ANGLE = 0x0c;
const ANGLE = 0x0e;
const MAGNITUDE = 0x1b;

export interface MagnetStatus {
  readonly detected: boolean;
  readonly tooWeak: boolean;
  readonly tooStrong: boolean;
}

export class VirtualAS5600 extends MagneticEncoder {
  readonly kind = "as5600";
  protected override readonly repeated = new Set([RAW_ANGLE, ANGLE, MAGNITUDE]);
  #magnet: MagnetStatus = { detected: true, tooWeak: false, tooStrong: false };

  constructor({ address = 0x36 }: VirtualI2cOptions = {}) {
    super(address, 4096);
    this.setMagnetStatus({});
  }

  /** Values left out stay as they are. */
  setMagnetStatus(change: Partial<MagnetStatus>): void {
    this.#magnet = { ...this.#magnet, ...change };
    const { detected, tooWeak, tooStrong } = this.#magnet;
    this.registers[STATUS] =
      (Number(detected) << 5) | (Number(tooWeak) << 4) | (Number(tooStrong) << 3);
  }

  snapshot() {
    return { kind: this.kind, ...this.angle(), magnet: this.#magnet } as const;
  }

  /** ANGLE equals RAW_ANGLE as long as no zero position is programmed. */
  protected store(raw: number): void {
    for (const register of [RAW_ANGLE, ANGLE]) {
      this.registers[register] = raw >> 8;
      this.registers[register + 1] = raw;
    }
  }
}
