import type { VirtualI2cOptions } from "../types.ts";
import { ByteRegisters } from "./registers.ts";

const FULL = 0x10_00;
const PRE_SCALE = 0xfe;

export class VirtualPCA9685 extends ByteRegisters {
  readonly kind = "pca9685";

  constructor({ address = 0x40 }: VirtualI2cOptions = {}) {
    super(address);
    this.increment = false;
    this.registers[0] = 1;
    this.registers[PRE_SCALE] = 0x1e;
  }

  channelDuty(channel: number): number {
    if (!Number.isInteger(channel) || channel < 0 || channel > 15) {
      throw new RangeError(`invalid PCA9685 channel ${channel}`);
    }
    const offset = 6 + 4 * channel;
    const on = this.view.getUint16(offset, true);
    const off = this.view.getUint16(offset + 2, true);
    if ((off & FULL) !== 0) {
      return 0;
    }
    if ((on & FULL) !== 0) {
      return 1;
    }
    return ((off - on) & 0x0f_ff) / 4096;
  }

  state() {
    const frequencyHz = 25_000_000 / (4096 * (this.view.getUint8(PRE_SCALE) + 1));
    const duties = Array.from({ length: 16 }, (_, channel) => this.channelDuty(channel));
    return { kind: this.kind, frequencyHz, duties } as const;
  }

  override write(data: Uint8Array): void {
    if (data[0] === PRE_SCALE && data.length > 1 && (this.view.getUint8(0) & 0x10) === 0) {
      return;
    }
    super.write(data);
    this.increment = (this.view.getUint8(0) & 0x20) !== 0;
    if (data.length > 1) {
      this.report();
    }
  }
}
