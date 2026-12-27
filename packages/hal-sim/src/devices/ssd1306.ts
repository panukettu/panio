import type { DeviceHost, Mono1Frame, VirtualI2cDevice } from "../types.ts";

const COLUMNS = 128;
const PAGES = 8;
const DATA_STREAM = 0x40;
const DISPLAY_OFF_STATUS = 0x40;

/** Argument bytes after each command; the ones not listed have none. */
const ARGUMENT_COUNTS: ReadonlyMap<number, number> = new Map([
  [0x20, 1], // addressing mode
  [0x21, 2], // column window
  [0x22, 2], // page window
  [0x26, 6], // horizontal scroll
  [0x27, 6],
  [0x29, 5], // diagonal scroll
  [0x2a, 5],
  [0x81, 1], // contrast
  [0x8d, 1], // charge pump
  [0xa3, 2], // vertical scroll area
  [0xa8, 1], // multiplex ratio
  [0xad, 1], // internal IREF
  [0xd3, 1], // vertical offset
  [0xd5, 1], // clock divider
  [0xd9, 1], // pre-charge period
  [0xda, 1], // COM pin layout
  [0xdb, 1], // VCOMH level
]);

export interface VirtualSSD1306Options {
  readonly address?: number;
  readonly width?: number;
  readonly height?: number;
}

/**
 * SSD1306 with its whole 128x64 RAM in horizontal addressing mode. Panels narrower than that show
 * the center columns. Mirroring and scrolling do not affect the reported pixels.
 */
export class VirtualSSD1306 implements VirtualI2cDevice {
  readonly kind = "ssd1306";
  readonly address: number;
  readonly #width: number;
  readonly #height: number;
  readonly #ram = new Uint8Array(COLUMNS * PAGES);
  #host: DeviceHost | undefined;
  /** A command and its arguments so far; they may arrive in separate transactions. */
  #command: number[] = [];
  #columns = { first: 0, last: COLUMNS - 1 };
  #pages = { first: 0, last: PAGES - 1 };
  #column = 0;
  #page = 0;
  #contrast = 0x7f;
  #displayOn = false;
  #inverted = false;

  constructor({ address = 0x3c, width = COLUMNS, height = 64 }: VirtualSSD1306Options = {}) {
    this.address = address;
    this.#width = width;
    this.#height = height;
  }

  connect(host: DeviceHost): void {
    this.#host = host;
  }

  write(data: Uint8Array): void {
    const [control = 0] = data;
    const isData = (control & DATA_STREAM) !== 0;
    for (const byte of data.subarray(1)) {
      if (isData) {
        this.#store(byte);
      } else {
        this.#decode(byte);
      }
    }
  }

  read(into: Uint8Array): void {
    into.fill(this.#displayOn ? 0 : DISPLAY_OFF_STATUS);
  }

  frame(): Mono1Frame {
    const first = (COLUMNS - this.#width) >> 1;
    const pages = (this.#height + 7) >> 3;
    const pixels = new Uint8Array(this.#width * pages);
    for (let page = 0; page < pages; page += 1) {
      const start = page * COLUMNS + first;
      pixels.set(this.#ram.subarray(start, start + this.#width), page * this.#width);
    }
    return {
      format: "mono1",
      width: this.#width,
      height: this.#height,
      pixels,
      displayOn: this.#displayOn,
      contrast: this.#contrast,
      inverted: this.#inverted,
    };
  }

  #store(byte: number): void {
    this.#ram[this.#page * COLUMNS + this.#column] = byte;
    if (this.#column !== this.#columns.last) {
      this.#column = (this.#column + 1) % COLUMNS;
      return;
    }
    this.#column = this.#columns.first;
    if (this.#page !== this.#pages.last) {
      this.#page = (this.#page + 1) % PAGES;
      return;
    }
    this.#page = this.#pages.first;
    this.#show();
  }

  #decode(byte: number): void {
    this.#command.push(byte);
    const [code = 0, first = 0, last = 0] = this.#command;
    if (this.#command.length > (ARGUMENT_COUNTS.get(code) ?? 0)) {
      this.#command = [];
      this.#execute(code, first, last);
    }
  }

  #execute(code: number, first: number, last: number): void {
    switch (code) {
      case 0x21: {
        this.#columns = { first: first % COLUMNS, last: last % COLUMNS };
        this.#column = this.#columns.first;
        break;
      }
      case 0x22: {
        this.#pages = { first: first % PAGES, last: last % PAGES };
        this.#page = this.#pages.first;
        break;
      }
      case 0x81: {
        this.#contrast = first;
        this.#show();
        break;
      }
      default: {
        this.#executeSwitch(code);
      }
    }
  }

  #executeSwitch(code: number): void {
    const isInversion = code === 0xa6 || code === 0xa7;
    const isPower = code === 0xae || code === 0xaf;
    if (isInversion) {
      this.#inverted = code === 0xa7;
    }
    if (isPower) {
      this.#displayOn = code === 0xaf;
    }
    if (isInversion || isPower) {
      this.#show();
    }
  }

  #show(): void {
    this.#host?.showFrame(this.frame());
  }
}
