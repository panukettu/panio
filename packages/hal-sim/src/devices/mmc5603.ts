import type { VirtualI2cOptions } from "../types.ts";
import { RegisterModel } from "./ds1307.ts";
import { requireFinite } from "./registers.ts";

const REGISTER_COUNT = 256;
const LAST_FIELD_REGISTER = 0x08;
const STATUS = 0x18;
const MEASURED = 0x40;
const CONTROL = 0x1b;
const MEASURE = 0x01;
const PRODUCT_ID = 0x39;
const MMC5603_ID = 0x10;
const MEASUREMENT_US = 6600;

const ZERO_FIELD = 0x8_00_00;
const MAX_COUNT = 0xf_ff_ff;
/** 16384 per gauss. */
const COUNTS_PER_MICROTESLA = 160;

export interface MagneticField {
  readonly xUt: number;
  readonly yUt: number;
  readonly zUt: number;
}

export function requireField(xUt: number, yUt: number, zUt: number): MagneticField {
  return {
    xUt: requireFinite("xUt", xUt),
    yUt: requireFinite("yUt", yUt),
    zUt: requireFinite("zUt", zUt),
  };
}

function counts(microtesla: number): number {
  const raw = Math.round(microtesla * COUNTS_PER_MICROTESLA) + ZERO_FIELD;
  return Math.min(MAX_COUNT, Math.max(0, raw));
}

export interface Mmc5603State extends MagneticField {
  readonly kind: "mmc5603";
}

/** Measures on demand. The continuous mode is not simulated. */
export class VirtualMMC5603 extends RegisterModel<Mmc5603State> {
  readonly kind = "mmc5603";
  #field: MagneticField = { xUt: 0, yUt: 0, zUt: 0 };

  constructor({ address = 0x30 }: VirtualI2cOptions = {}) {
    super(address, REGISTER_COUNT);
    this.registers[PRODUCT_ID] = MMC5603_ID;
  }

  setField(xUt: number, yUt: number, zUt: number): void {
    this.#field = requireField(xUt, yUt, zUt);
    this.report();
  }

  /** Only the control register does anything here. */
  override write([register = 0, bits = 0]: Uint8Array): void {
    this.pointer = register;
    if (register === CONTROL && (bits & MEASURE) !== 0) {
      this.registers[STATUS] = 0;
      this.host?.schedule(MEASUREMENT_US, () => this.#measure());
    }
  }

  state(): Mmc5603State {
    return { kind: this.kind, ...this.#field };
  }

  protected override register(index: number): number {
    if (index <= LAST_FIELD_REGISTER) {
      this.registers[STATUS] = super.register(STATUS) & ~MEASURED;
    }
    return super.register(index);
  }

  /** The low four bits of all axes follow the high ones. */
  #measure(): void {
    const { xUt, yUt, zUt } = this.#field;
    const axes = [xUt, yUt, zUt].map(counts);
    this.registers.set(axes.flatMap((raw) => [raw >> 12, (raw >> 4) & 0xff]));
    this.registers.set(
      axes.map((raw) => (raw & 0x0f) << 4),
      6,
    );
    this.registers[STATUS] = MEASURED;
  }
}
