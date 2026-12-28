import type { VirtualI2cDevice, VirtualI2cOptions } from "../types.ts";

interface SourcePdo {
  readonly voltageMv: number;
  readonly currentMa: number;
}

interface Request {
  readonly index: number;
  readonly maxCurrentMa: number;
  readonly messageId: number;
}

export interface VirtualFUSB302Options extends VirtualI2cOptions {
  readonly cc?: 0 | 1 | 2;
  readonly pdos?: readonly SourcePdo[];
  readonly powerReady?: boolean;
}

function fixed({ voltageMv, currentMa }: SourcePdo): number {
  const voltage = voltageMv / 50;
  const current = currentMa / 10;
  if (
    !Number.isInteger(voltage) ||
    voltage < 1 ||
    voltage > 1023 ||
    !Number.isInteger(current) ||
    current < 1 ||
    current > 1023
  ) {
    throw new RangeError("Invalid fixed PDO");
  }
  return (voltage << 10) | current;
}

function parse(data: Uint8Array): Request | undefined {
  const start = [0x43, 0x12, 0x12, 0x12, 0x13, 0x86, 0x42];
  const end = [0xff, 0x14, 0xfe, 0xa1];
  if (
    data.length !== 16 ||
    !start.every((v, i) => data[i] === v) ||
    !end.every((v, i) => data[i + 12] === v)
  ) {
    return undefined;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const header = view.getUint16(6, true);
  const rdo = view.getUint32(8, true);
  if ((header & 0xf0_00) !== 0x10_00 || ((rdo >> 10) & 1023) !== (rdo & 1023)) {
    return undefined;
  }
  return { index: rdo >>> 28, maxCurrentMa: (rdo & 1023) * 10, messageId: (header >> 9) & 7 };
}

export class VirtualFUSB302 implements VirtualI2cDevice {
  readonly kind = "fusb302";
  readonly address: number;
  readonly #regs = new Uint8Array(256);
  readonly #rx: number[] = [];
  readonly #powerReady: boolean;
  #pdos: number[] = [];
  #pointer = 0;
  #cc: 0 | 1 | 2;
  #id = 0;
  lastRequest: Request | undefined;

  constructor({
    address = 0x22,
    cc = 1,
    pdos = [{ voltageMv: 5000, currentMa: 3000 }],
    powerReady = true,
  }: VirtualFUSB302Options = {}) {
    this.address = address;
    this.#cc = cc;
    this.#powerReady = powerReady;
    this.#reset();
    this.setPdos(pdos);
  }

  #reset(): void {
    this.#regs.fill(0);
    this.#regs[1] = 0x91;
    this.#rx.length = 0;
    this.#id = 0;
    this.lastRequest = undefined;
  }

  setCc(cc: 0 | 1 | 2): void {
    this.#cc = cc;
    this.#rx.length = 0;
    this.#advertise();
  }

  setPdos(pdos: readonly SourcePdo[]): void {
    if (pdos.length < 1 || pdos.length > 7) {
      throw new RangeError("Expected 1 to 7 PDOs");
    }
    this.#pdos = pdos.map(fixed);
    this.#advertise();
  }

  #connected(): boolean {
    return (
      this.#cc !== 0 &&
      this.#regs[11] === 15 &&
      this.#regs[2] === (3 | (this.#cc << 2)) &&
      ((this.#regs[3] ?? 0) & 7) === (4 | this.#cc)
    );
  }

  #advertise(): void {
    if (this.#connected()) {
      this.#message(1, this.#pdos);
    }
  }

  #message(type: number, objects: readonly number[] = []): void {
    const header = (objects.length << 12) | (this.#id << 9) | 0x01_60 | type;
    this.#id = (this.#id + 1) & 7;
    this.#rx.push(0xe0, header & 255, header >> 8);
    for (const pdo of objects) {
      this.#rx.push(pdo & 255, (pdo >> 8) & 255, (pdo >> 16) & 255, pdo >>> 24);
    }
    this.#rx.push(0, 0, 0, 0);
  }

  #request(data: Uint8Array): void {
    const request = parse(data);
    if (!request || !this.#connected()) {
      return;
    }
    this.lastRequest = request;
    const source = this.#pdos[request.index - 1];
    if (source === undefined || request.maxCurrentMa > (source & 1023) * 10) {
      this.#message(4);
      return;
    }
    this.#message(3);
    if (this.#powerReady) {
      this.#message(6);
    }
  }

  write(data: Uint8Array): void {
    const [reg = 0, value = 0] = data;
    this.#pointer = reg;
    if (data.length < 2) {
      return;
    }
    if (reg === 0x43) {
      this.#request(data);
      return;
    }
    this.#writeRegister(reg, value);
  }

  #writeRegister(reg: number, value: number): void {
    this.#regs[reg] = value;
    if (reg === 0x07 && (value & 4) !== 0) {
      this.#rx.length = 0;
      this.#regs[reg] = value & ~4;
    }
    if (reg === 12 && (value & 1) !== 0) {
      this.#reset();
    }
    if (reg === 3) {
      this.#advertise();
    }
  }

  read(into: Uint8Array): void {
    for (let i = 0; i < into.length; i += 1) {
      into[i] = this.#byte();
      if (this.#pointer !== 0x43) {
        this.#pointer = (this.#pointer + 1) & 255;
      }
    }
  }

  #level(): number {
    const active = this.#cc !== 0 && ((this.#regs[2] ?? 0) & 12) === this.#cc << 2;
    return active ? 3 : 0;
  }

  #byte(): number {
    switch (this.#pointer) {
      case 0x40: {
        return this.#level() | (this.#rx.length === 0 ? 0 : 0x10);
      }
      case 0x41: {
        return this.#rx.length === 0 ? 0x20 : 0;
      }
      case 0x43: {
        return this.#rx.shift() ?? 0;
      }
      default: {
        return this.#regs[this.#pointer] ?? 0;
      }
    }
  }
}
