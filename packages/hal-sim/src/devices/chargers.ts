import type { VirtualI2cDevice, VirtualI2cOptions } from "../types.ts";
import { requireFinite } from "./registers.ts";

interface Reading {
  readonly busMv: number;
  readonly busMa: number;
  readonly batteryMv: number;
  readonly batteryMa: number;
  readonly charging: boolean;
  readonly discharging: boolean;
  readonly fastCharge: boolean;
}

interface BuckReading {
  readonly protocol: number;
  readonly busMv: number;
  readonly busMa: number;
}

export interface VirtualIP236xOptions extends VirtualI2cOptions, Partial<Reading> {}
export interface VirtualSW2303Options extends VirtualI2cOptions, Partial<BuckReading> {}

abstract class Charger implements VirtualI2cDevice {
  abstract readonly kind: string;
  readonly address: number;
  protected readonly registers = new DataView(new ArrayBuffer(256));
  #pointer = 0;

  constructor(address: number) {
    this.address = address;
  }

  write(data: Uint8Array): void {
    this.#pointer = data[0] ?? 0;
  }

  read(into: Uint8Array): void {
    for (let i = 0; i < into.length; i += 1) {
      into[i] = this.registers.getUint8(this.#pointer);
      this.#pointer = (this.#pointer + 1) & 255;
    }
  }
}

function counts(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, Math.round(requireFinite("reading", value))));
}

abstract class VirtualIP236x extends Charger {
  readonly kind: "ip2368" | "ip2366" | "ip2363" | "ip2369";

  constructor(kind: VirtualIP236x["kind"], options: VirtualIP236xOptions) {
    super(options.address ?? 0x75);
    this.kind = kind;
    this.setReading(options);
  }

  setReading(change: Partial<Reading>): void {
    const r = this.registers;
    const { batteryMv, busMv, batteryMa, busMa } = change;
    if (batteryMv !== undefined) {
      r.setUint16(0x50, counts(batteryMv, 0, 65_535), true);
    }
    if (busMv !== undefined) {
      r.setUint16(0x52, counts(busMv, 0, 65_535), true);
    }
    if (batteryMa !== undefined) {
      r.setInt16(0x6e, counts(batteryMa, -32_768, 32_767), true);
    }
    if (busMa !== undefined) {
      r.setInt16(0x70, counts(busMa, -32_768, 32_767), true);
    }
    this.#state(change);
  }

  #state({ charging, discharging, fastCharge }: Partial<Reading>): void {
    this.#flag(0x31, 0x20, charging);
    if (this.kind !== "ip2363") {
      this.#flag(0x31, 8, discharging);
    }
    this.#flag(this.kind === "ip2369" ? 0x31 : 0x32, 0x40, fastCharge);
  }

  #flag(reg: number, mask: number, value: boolean | undefined): void {
    if (value !== undefined) {
      const flags = this.registers.getUint8(reg);
      this.registers.setUint8(reg, value ? flags | mask : flags & ~mask);
    }
  }
}

export class VirtualIP2368 extends VirtualIP236x {
  constructor(options: VirtualIP236xOptions = {}) {
    super("ip2368", options);
  }
}

export class VirtualIP2366 extends VirtualIP236x {
  constructor(options: VirtualIP236xOptions = {}) {
    super("ip2366", options);
  }
}

export class VirtualIP2363 extends VirtualIP236x {
  constructor(options: VirtualIP236xOptions = {}) {
    super("ip2363", options);
  }
}

export class VirtualIP2369 extends VirtualIP236x {
  constructor(options: VirtualIP236xOptions = {}) {
    super("ip2369", options);
  }
}

export class VirtualSW2303 extends Charger {
  readonly kind = "sw2303";

  constructor(options: VirtualSW2303Options = {}) {
    super(options.address ?? 0x3c);
    this.setReading(options);
  }

  setReading({ protocol, busMv, busMa }: Partial<BuckReading>): void {
    if (protocol !== undefined) {
      this.registers.setUint8(1, counts(protocol, 0, 255));
    }
    if (busMv !== undefined) {
      this.registers.setUint16(3, counts(busMv / 6, 0, 4095), true);
    }
    if (busMa !== undefined) {
      this.registers.setUint16(5, counts(busMa / 2.5, 0, 4095), true);
    }
  }
}
