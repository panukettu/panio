import type { VirtualI2cDevice, VirtualI2cOptions } from "../types.ts";

/** Byte registers behind an auto-incrementing pointer that hold an angle of `steps` per turn. */
export abstract class MagneticEncoder implements VirtualI2cDevice {
  abstract readonly kind: string;
  readonly address: number;
  protected readonly registers = new Uint8Array(256);
  protected raw = 0;
  readonly #steps: number;
  #pointer = 0;

  /** `steps` is a power of two. */
  constructor(address: number, steps: number) {
    this.address = address;
    this.#steps = steps;
  }

  /** Any number of turns in either direction. */
  setAngleDegrees(degrees: number): void {
    this.raw = Math.round((degrees / 360) * this.#steps) & (this.#steps - 1);
    this.store(this.raw);
  }

  write([register = 0]: Uint8Array): void {
    this.#pointer = register;
  }

  read(into: Uint8Array): void {
    into.set(this.registers.subarray(this.#pointer, this.#pointer + into.length));
    this.#pointer += into.length;
  }

  protected angle() {
    return { raw: this.raw, degrees: (this.raw * 360) / this.#steps };
  }

  protected abstract store(raw: number): void;
}

export class VirtualMT6701 extends MagneticEncoder {
  readonly kind = "mt6701";

  constructor({ address = 0x06 }: VirtualI2cOptions = {}) {
    super(address, 16_384);
  }

  snapshot() {
    return { kind: this.kind, ...this.angle() } as const;
  }

  protected store(raw: number): void {
    this.registers[0x03] = raw >> 6;
    this.registers[0x04] = (raw & 0x3f) << 2;
  }
}
