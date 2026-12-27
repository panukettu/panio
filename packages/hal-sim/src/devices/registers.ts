import type { DeviceHost, PeripheralState, VirtualI2cDevice } from "../types.ts";

export function requireFinite(name: string, value: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be finite, not ${value}`);
  }
  return value;
}

export abstract class Peripheral implements VirtualI2cDevice {
  abstract readonly kind: PeripheralState["kind"];
  readonly address: number;
  protected host: DeviceHost | undefined;
  protected pointer = 0;

  constructor(address: number) {
    this.address = address;
  }

  connect(host: DeviceHost): void {
    this.host = host;
    this.report();
  }

  protected report(): void {
    this.host?.showPeripheral(this.state());
  }

  abstract state(): PeripheralState;
  abstract write(data: Uint8Array): void;
  abstract read(into: Uint8Array): void;
}

export abstract class ByteRegisters extends Peripheral {
  protected readonly registers = new Uint8Array(256);
  protected readonly view = new DataView(this.registers.buffer);
  protected increment = true;

  write(data: Uint8Array): void {
    this.pointer = data[0] ?? 0;
    for (const byte of data.subarray(1)) {
      this.registers[this.pointer] = byte;
      this.#advance();
    }
  }

  read(into: Uint8Array): void {
    for (let i = 0; i < into.length; i += 1) {
      into[i] = this.registers[this.pointer] ?? 0;
      this.#advance();
    }
  }

  #advance(): void {
    if (this.increment) {
      this.pointer = (this.pointer + 1) & 0xff;
    }
  }
}

/** A transaction selects a single big-endian word. The register pointer stays put. */
export abstract class WordRegisters extends Peripheral {
  protected abstract word(register: number): number;
  protected abstract configure(config: number): void;
  protected abstract readonly configRegister: number;

  write(data: Uint8Array): void {
    const [register = 0, hi = 0, lo = 0] = data;
    this.pointer = register;
    if (data.length === 3 && register === this.configRegister) {
      this.configure((hi << 8) | lo);
    }
  }

  read(into: Uint8Array): void {
    const value = this.word(this.pointer);
    for (let i = 0; i < into.length; i += 1) {
      into[i] = i % 2 === 0 ? value >> 8 : value;
    }
  }
}
