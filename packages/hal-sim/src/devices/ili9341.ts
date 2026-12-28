import type { DeviceHost, Rgb565Frame, VirtualSpiDevice } from "../types.ts";

const BYTES_PER_PIXEL = 2;
/** The low bits of COLMOD select the format on the wire. */
const COLOR_FORMAT_MASK = 0x07;
export const COLOR_16_BIT = 0x05;
export const COLOR_18_BIT = 0x06;
const SOFTWARE_RESET = 0x01;
const SLEEP_IN = 0x10;
const SLEEP_OUT = 0x11;
const DISPLAY_OFF = 0x28;
const DISPLAY_ON = 0x29;
const COLUMNS = 0x2a;
const ROWS = 0x2b;
const WRITE_PIXELS = 0x2c;
const COLOR_FORMAT = 0x3a;
const CONTINUE_PIXELS = 0x3c;

interface PanelOptions {
  readonly dcPinId: number;
  readonly width: number;
  readonly height: number;
  /** What the interface of the panel supports. Pixels in another format are dropped. */
  readonly colorFormats: readonly number[];
  /** 16-bit shift registers feed the panel, which takes the lower half of a word as a command. */
  readonly isWide?: boolean;
}

interface AddressRange {
  readonly first: number;
  readonly size: number;
}

function addressRange([a = 0, b = 0, c = 0, d = 0]: readonly number[]): AddressRange {
  const first = (a << 8) | b;
  return { first, size: Math.max(0, ((c << 8) | d) - first + 1) };
}

/** Pixels of 18 bits come in three bytes, whose top bits hold a color each. */
function toRgb565([red = 0, green = 0, blue = 0]: readonly number[]): readonly number[] {
  const color = ((red & 0xf8) << 8) | ((green & 0xfc) << 3) | (blue >> 3);
  return [color >> 8, color & 0xff];
}

/**
 * A panel with the MIPI command set and its whole RAM. Pixels of the window beyond the panel are
 * lost. Mirroring, inversion and BGR order are ignored: apps set them to make the panel show the
 * pixels they send.
 */
export abstract class VirtualColorPanel implements VirtualSpiDevice {
  abstract readonly kind: string;
  readonly #dcPinId: number;
  readonly #width: number;
  readonly #height: number;
  readonly #colorFormats: readonly number[];
  readonly #isWide: boolean;
  readonly #pixels: Uint8Array;
  #host: DeviceHost | undefined;
  #command = 0;
  #parameters: number[] = [];
  #columns: AddressRange;
  #rows: AddressRange;
  /** Bytes of RGB565 written to the window since RAMWR was last sent. */
  #cursor = 0;
  /** Bytes of an 18-bit pixel whose last ones have not arrived. */
  #partial: readonly number[] = [];
  #colorFormat = COLOR_18_BIT;
  #awake = false;
  #enabled = false;

  constructor({ dcPinId, width, height, colorFormats, isWide = false }: PanelOptions) {
    this.#dcPinId = dcPinId;
    this.#colorFormats = colorFormats;
    this.#isWide = isWide;
    this.#width = width;
    this.#height = height;
    this.#pixels = new Uint8Array(width * height * BYTES_PER_PIXEL);
    this.#columns = { first: 0, size: width };
    this.#rows = { first: 0, size: height };
  }

  connect(host: DeviceHost): void {
    this.#host = host;
  }

  /** Half a word at the end of a transfer never leaves the shift registers. */
  transfer(sent: Uint8Array): void {
    const data = this.#isWide ? sent.subarray(0, sent.length & ~1) : sent;
    if (this.#host?.readPin(this.#dcPinId) === true) {
      this.#receive(data);
      return;
    }
    for (const code of this.#lowerBytes(data)) {
      this.#start(code);
    }
  }

  frame(): Rgb565Frame {
    return {
      format: "rgb565",
      width: this.#width,
      height: this.#height,
      pixels: Uint8Array.from(this.#pixels),
      displayOn: this.#awake && this.#enabled,
    };
  }

  #receive(data: Uint8Array): void {
    if (this.#command === WRITE_PIXELS || this.#command === CONTINUE_PIXELS) {
      this.#draw(this.#decode(data));
    } else {
      this.#parameters.push(...this.#lowerBytes(data));
      this.#configure();
    }
  }

  #lowerBytes(data: Uint8Array): Uint8Array {
    return this.#isWide ? data.filter((_, index) => index % 2 === 1) : data;
  }

  #start(code: number): void {
    this.#command = code;
    this.#parameters = [];
    if (code === WRITE_PIXELS) {
      this.#cursor = 0;
      this.#partial = [];
    } else if (code === SOFTWARE_RESET) {
      this.#reset();
    } else if (code === SLEEP_IN || code === SLEEP_OUT) {
      this.#setPower(code === SLEEP_OUT, this.#enabled);
    } else if (code === DISPLAY_OFF || code === DISPLAY_ON) {
      this.#setPower(this.#awake, code === DISPLAY_ON);
    }
  }

  #reset(): void {
    this.#colorFormat = COLOR_18_BIT;
    this.#columns = { first: 0, size: this.#width };
    this.#rows = { first: 0, size: this.#height };
    this.#setPower(false, false);
  }

  #configure(): void {
    const [format = 0] = this.#parameters;
    if (this.#command === COLOR_FORMAT) {
      this.#colorFormat = format & COLOR_FORMAT_MASK;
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

  /** Pixels as RGB565. */
  #decode(data: Uint8Array): Uint8Array {
    if (!this.#colorFormats.includes(this.#colorFormat)) {
      return new Uint8Array();
    }
    if (this.#colorFormat === COLOR_16_BIT) {
      return data;
    }
    const bytes = [...this.#partial, ...data];
    const whole = bytes.length - (bytes.length % 3);
    this.#partial = bytes.slice(whole);
    const pixels = Array.from({ length: whole / 3 }, (_, index) =>
      toRgb565(bytes.slice(3 * index, 3 * index + 3)),
    );
    return Uint8Array.from(pixels.flat());
  }

  /** Shows a frame whenever the window is full. */
  #draw(data: Uint8Array): void {
    let rest = this.#columns.size * this.#rows.size > 0 ? data : data.subarray(0, 0);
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
    const left = this.#columns.first * BYTES_PER_PIXEL + column;
    const lineBytes = this.#width * BYTES_PER_PIXEL;
    if (row < this.#height && left < lineBytes) {
      this.#pixels.set(chunk.subarray(0, lineBytes - left), row * lineBytes + left);
    }
    this.#cursor = (this.#cursor + chunk.length) % (stride * this.#rows.size);
    return data.subarray(chunk.length);
  }
}

export interface VirtualILI9341Options {
  readonly dcPinId: number;
}

/** 240x320 pixels. */
export class VirtualILI9341 extends VirtualColorPanel {
  readonly kind = "ili9341";

  constructor({ dcPinId }: VirtualILI9341Options) {
    super({ dcPinId, width: 240, height: 320, colorFormats: [COLOR_16_BIT, COLOR_18_BIT] });
  }
}
