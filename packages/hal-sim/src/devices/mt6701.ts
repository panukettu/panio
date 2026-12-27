import type { AngleReading, VirtualI2cOptions } from "../types.ts";
import { Peripheral, requireFinite } from "./registers.ts";

/** Byte registers behind an auto-incrementing pointer that hold an angle of `steps` per turn. */
export abstract class MagneticEncoder extends Peripheral {
  protected readonly registers = new Uint8Array(256);
  protected raw = 0;
  /** High bytes. A pointer set to one of them goes back to it after the low byte. */
  protected readonly repeated: ReadonlySet<number> = new Set();
  readonly #steps: number;
  /** The register that the last write selected. */
  #selected = 0;

  /** `steps` is a power of two. */
  constructor(address: number, steps: number) {
    super(address);
    this.#steps = steps;
  }

  /** Any number of turns in either direction. */
  setAngleDegrees(degrees: number): void {
    this.turn(degrees);
    this.report();
  }

  write([register = 0]: Uint8Array): void {
    this.#selected = register;
    this.pointer = register;
  }

  read(into: Uint8Array): void {
    for (let i = 0; i < into.length; i += 1) {
      into[i] = this.registers[this.pointer] ?? 0;
      const isRepeated = this.repeated.has(this.#selected) && this.pointer === this.#selected + 1;
      this.pointer = isRepeated ? this.#selected : this.pointer + 1;
    }
  }

  /** Leaves it to the caller to report the change. */
  protected turn(degrees: number): void {
    const turns = requireFinite("degrees", degrees) / 360;
    this.raw = Math.round(turns * this.#steps) & (this.#steps - 1);
    this.store(this.raw);
  }

  protected angle(): AngleReading {
    return { raw: this.raw, degrees: (this.raw * 360) / this.#steps };
  }

  protected abstract store(raw: number): void;
}

export class VirtualMT6701 extends MagneticEncoder {
  readonly kind = "mt6701";

  constructor({ address = 0x06 }: VirtualI2cOptions = {}) {
    super(address, 16_384);
  }

  state() {
    return { kind: this.kind, ...this.angle() } as const;
  }

  snapshot() {
    return this.state();
  }

  protected store(raw: number): void {
    this.registers[0x03] = raw >> 6;
    this.registers[0x04] = (raw & 0x3f) << 2;
  }
}
