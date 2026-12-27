import type { VirtualI2cOptions } from "../types.ts";
import { I2cModel } from "./ds1307.ts";

const SIZE = 4096;
const PAGE = 32;
const ERASED = 0xff;
const WRITE_CYCLE_US = 5000;

export interface At24c32State {
  readonly kind: "at24c32";
  /** The address of the next byte to read. */
  readonly pointer: number;
  readonly isWriting: boolean;
}

/**
 * The bus cannot refuse a transfer to a device, so a chip in its write cycle ignores writes and
 * answers reads like an open bus.
 */
export class VirtualAT24C32 extends I2cModel<At24c32State> {
  readonly kind = "at24c32";
  readonly #memory = new Uint8Array(SIZE).fill(ERASED);
  #pointer = 0;
  #isWriting = false;

  constructor({ address = 0x50 }: VirtualI2cOptions = {}) {
    super(address);
  }

  /** Fills the memory without a write cycle. */
  load(address: number, data: ArrayLike<number>): void {
    this.#memory.set(data, address);
  }

  write([high = 0, low = 0, ...values]: Uint8Array): void {
    if (this.#isWriting) {
      return;
    }
    this.#pointer = ((high << 8) | low) % SIZE;
    for (const value of values) {
      this.#memory[this.#pointer] = value;
      const page = this.#pointer - (this.#pointer % PAGE);
      this.#pointer = page + ((this.#pointer + 1) % PAGE);
    }
    if (values.length > 0) {
      this.#startWriteCycle();
    }
  }

  read(into: Uint8Array): void {
    if (this.#isWriting) {
      into.fill(ERASED);
      return;
    }
    for (const index of into.keys()) {
      into[index] = this.#memory[this.#pointer] ?? 0;
      this.#pointer = (this.#pointer + 1) % SIZE;
    }
  }

  state(): At24c32State {
    return { kind: this.kind, pointer: this.#pointer, isWriting: this.#isWriting };
  }

  override snapshot(): At24c32State & { readonly memory: Uint8Array } {
    return { ...this.state(), memory: Uint8Array.from(this.#memory) };
  }

  #startWriteCycle(): void {
    if (this.host === undefined) {
      return;
    }
    this.#isWriting = true;
    this.report();
    this.host.schedule(WRITE_CYCLE_US, () => {
      this.#isWriting = false;
      this.report();
    });
  }
}
