import type { DeviceHost, Rgb565Frame, VirtualSpiDevice } from "../types.ts";

const SIZE = 240;
const BYTES_PER_PIXEL = 2;
/** The low bits of COLMOD select the format on the wire. */
const COLOR_FORMAT_MASK = 0x07;
const COLOR_16_BIT = 0x05;
const COLUMNS = 0x2a;
const ROWS = 0x2b;
const WRITE_PIXELS = 0x2c;
const CONTINUE_PIXELS = 0x3c;

export interface VirtualGC9A01Options {
  readonly dcPinId: number;
}

interface AddressRange {
  readonly first: number;
  readonly size: number;
}

const FULL: AddressRange = { first: 0, size: SIZE };

/** Addresses outside the panel are cut off. */
function addressRange([a = 0, b = 0, c = 0, d = 0]: readonly number[]): AddressRange {
  const first = (a << 8) | b;
  const last = Math.min(SIZE - 1, (c << 8) | d);
  return { first, size: Math.max(0, last - first + 1) };
}

/**
 * GC9A01 with its 240x240 RAM, of which the glass shows a circle. Mirroring, inversion and BGR order
 * are ignored: apps set them to make the panel show the pixels they send.
 */
export class VirtualGC9A01 implements VirtualSpiDevice {
  readonly kind = "gc9a01";
  readonly #dcPinId: number;
  readonly #pixels = new Uint8Array(SIZE * SIZE * BYTES_PER_PIXEL);
  #host: DeviceHost | undefined;
  #command = 0;
  #parameters: number[] = [];
  #columns = FULL;
  #rows = FULL;
  /** Bytes written to the window since it or RAMWR was last sent. */
  #cursor = 0;
  #is16Bit = false;
  #awake = false;
  #enabled = false;

  constructor({ dcPinId }: VirtualGC9A01Options) {
    this.#dcPinId = dcPinId;
  }

  connect(host: DeviceHost): void {
    this.#host = host;
  }

  transfer(data: Uint8Array): void {
    if (this.#host?.readPin(this.#dcPinId) !== true) {
      for (const code of data) {
        this.#start(code);
      }
    } else if (this.#command === WRITE_PIXELS || this.#command === CONTINUE_PIXELS) {
      this.#draw(data);
    } else {
      this.#parameters.push(...data);
      this.#configure();
    }
  }

  frame(): Rgb565Frame {
    return {
      format: "rgb565",
      width: SIZE,
      height: SIZE,
      pixels: Uint8Array.from(this.#pixels),
      displayOn: this.#awake && this.#enabled,
    };
  }

  #start(code: number): void {
    this.#command = code;
    this.#parameters = [];
    if (code === COLUMNS || code === ROWS || code === WRITE_PIXELS) {
      this.#cursor = 0;
    }
    if (code === 0x10 || code === 0x11) {
      this.#setPower(code === 0x11, this.#enabled);
    } else if (code === 0x28 || code === 0x29) {
      this.#setPower(this.#awake, code === 0x29);
    }
  }

  #configure(): void {
    const [format = 0] = this.#parameters;
    if (this.#command === 0x3a) {
      this.#is16Bit = (format & COLOR_FORMAT_MASK) === COLOR_16_BIT;
    }
    if (this.#parameters.length !== 4) {
      return;
    }
    if (this.#command === COLUMNS) {
      this.#columns = addressRange(this.#parameters);
    } else if (this.#command === ROWS) {
      this.#rows = addressRange(this.#parameters);
    }
  }

  #setPower(awake: boolean, enabled: boolean): void {
    const wasOn = this.#awake && this.#enabled;
    this.#awake = awake;
    this.#enabled = enabled;
    if (wasOn !== (awake && enabled)) {
      this.#host?.showFrame(this.frame());
    }
  }

  /** Shows a frame whenever the window is full. Pixels in another format are dropped. */
  #draw(data: Uint8Array): void {
    const isDrawable = this.#is16Bit && this.#columns.size * this.#rows.size > 0;
    let rest = isDrawable ? data : data.subarray(0, 0);
    while (rest.length > 0) {
      rest = this.#drawRow(rest);
      if (this.#cursor === 0) {
        this.#host?.showFrame(this.frame());
      }
    }
  }

  /** Fills the current row of the window and returns the data for the next ones. */
  #drawRow(data: Uint8Array): Uint8Array {
    const stride = this.#columns.size * BYTES_PER_PIXEL;
    const column = this.#cursor % stride;
    const row = this.#rows.first + Math.floor(this.#cursor / stride);
    const chunk = data.subarray(0, stride - column);
    const start = (row * SIZE + this.#columns.first) * BYTES_PER_PIXEL;
    this.#pixels.set(chunk, start + column);
    this.#cursor = (this.#cursor + chunk.length) % (stride * this.#rows.size);
    return data.subarray(chunk.length);
  }
}
