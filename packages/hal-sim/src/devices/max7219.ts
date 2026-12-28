import type { DeviceHost, Mono1Frame, VirtualSpiDevice } from "../types.ts";

const ROWS = 8;
const COLUMNS = 8;
const REGISTERS = 16;
const INTENSITY = 0x0a;
const SCAN_LIMIT = 0x0b;
const NORMAL_OPERATION = 0x0c;
const DISPLAY_TEST = 0x0f;
const MAX_INTENSITY = 15;
const MAX_CONTRAST = 255;

export interface VirtualMAX7219Options {
  /** Modules in the chain; 1 by default. */
  readonly cascaded?: number;
}

function bit(registers: Uint8Array, register: number): boolean {
  return ((registers[register] ?? 0) & 1) !== 0;
}

function displayOn(registers: Uint8Array): boolean {
  return bit(registers, NORMAL_OPERATION) || bit(registers, DISPLAY_TEST);
}

/** What the LEDs show unless the module is shut down. Bit 7 is the leftmost pixel. */
function litRows(registers: Uint8Array): readonly number[] {
  const isTest = bit(registers, DISPLAY_TEST);
  const limit = (registers[SCAN_LIMIT] ?? 0) & 7;
  return Array.from({ length: ROWS }, (_, row) => {
    const bits = row <= limit ? (registers[row + 1] ?? 0) : 0;
    return isTest ? 0xff : bits;
  });
}

/** From rows of pixels to columns with the least significant bit on top. */
function litColumns(registers: Uint8Array): readonly number[] {
  if (!displayOn(registers)) {
    return Array.from({ length: COLUMNS }, () => 0);
  }
  const rows = litRows(registers);
  return Array.from({ length: COLUMNS }, (_, column) =>
    rows
      .map((bits, row) => ((bits >> (COLUMNS - 1 - column)) & 1) << row)
      .reduce((sum, pixel) => sum | pixel, 0),
  );
}

/**
 * A chain of 8x8 matrices, with module 0 on the left. All registers are zero after power-up: the
 * modules are shut down and scan one row. The BCD decoder is for digits and not simulated.
 */
export class VirtualMAX7219 implements VirtualSpiDevice {
  readonly kind = "max7219";
  readonly #modules: readonly Uint8Array[];
  /** 16 bits for each module. The first ones are in the last module. */
  #chain: Uint8Array;
  #host: DeviceHost | undefined;

  constructor({ cascaded = 1 }: VirtualMAX7219Options = {}) {
    this.#modules = Array.from({ length: cascaded }, () => new Uint8Array(REGISTERS));
    this.#chain = new Uint8Array(cascaded * 2);
  }

  connect(host: DeviceHost): void {
    this.#host = host;
  }

  /** Chip select rises at the end, which latches what the chain holds by then. */
  transfer(data: Uint8Array): void {
    this.#chain = Uint8Array.of(...this.#chain, ...data).slice(-this.#chain.length);
    const latched = this.#modules.map((registers, module) => this.#latch(registers, module));
    if (latched.some((register) => register !== 0)) {
      this.#host?.showFrame(this.frame());
    }
  }

  frame(): Mono1Frame {
    const [first] = this.#modules;
    const intensity = (first?.[INTENSITY] ?? 0) & MAX_INTENSITY;
    return {
      format: "mono1",
      width: this.#modules.length * COLUMNS,
      height: ROWS,
      pixels: Uint8Array.from(this.#modules.flatMap(litColumns)),
      displayOn: this.#modules.some(displayOn),
      contrast: (intensity * MAX_CONTRAST) / MAX_INTENSITY,
      inverted: false,
    };
  }

  snapshot() {
    const modules = this.#modules.map((registers) => ({
      rows: litRows(registers),
      intensity: (registers[INTENSITY] ?? 0) & MAX_INTENSITY,
      shutdown: !bit(registers, NORMAL_OPERATION),
    }));
    return { kind: this.kind, modules } as const;
  }

  /** Returns the register, where 0 is the one that does nothing. */
  #latch(registers: Uint8Array, module: number): number {
    const start = this.#chain.length - 2 * (module + 1);
    const [address = 0, value = 0] = this.#chain.subarray(start);
    const register = address & 0x0f;
    registers[register] = value;
    return register;
  }
}
