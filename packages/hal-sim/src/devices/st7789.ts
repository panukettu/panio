import type { DeviceHost, Rgb565Frame, VirtualSpiDevice } from "../types.ts";

const DEFAULT_SIZE = 240;
/** The low bits of COLMOD select the format on the wire. */
const COLOR_FORMAT_MASK = 0x07;
const COLOR_16_BIT = 0x05;

export interface VirtualST7789Options {
  readonly dcPinId: number;
  /** Size before the first frame; after it, the panel is as large as the window the app draws. */
  readonly width?: number;
  readonly height?: number;
}

interface AddressRange {
  readonly first: number;
  readonly last: number;
}

function addressRange([a = 0, b = 0, c = 0, d = 0]: readonly number[]): AddressRange {
  return { first: (a << 8) | b, last: (c << 8) | d };
}

function rangeSize({ first, last }: AddressRange): number {
  return Math.max(0, last - first + 1);
}

/**
 * ST7789 that shows the address window as the whole panel, so panel offsets need no configuration.
 * Inversion and BGR order are ignored: apps set them to make the panel show the colors they send.
 */
export class VirtualST7789 implements VirtualSpiDevice {
  readonly kind = "st7789";
  readonly #dcPinId: number;
  #host: DeviceHost | undefined;
  #command = 0;
  #parameters: number[] = [];
  #columns: AddressRange;
  #rows: AddressRange;
  #width: number;
  #height: number;
  #pixels: Uint8Array;
  #cursor = 0;
  #is16Bit = false;
  #awake = false;
  #enabled = false;

  constructor({ dcPinId, width = DEFAULT_SIZE, height = DEFAULT_SIZE }: VirtualST7789Options) {
    this.#dcPinId = dcPinId;
    this.#columns = { first: 0, last: width - 1 };
    this.#rows = { first: 0, last: height - 1 };
    this.#width = width;
    this.#height = height;
    this.#pixels = new Uint8Array(width * height * 2);
  }

  connect(host: DeviceHost): void {
    this.#host = host;
  }

  transfer(data: Uint8Array): void {
    if (this.#host?.readPin(this.#dcPinId) !== true) {
      for (const code of data) {
        this.#start(code);
      }
    } else if (this.#command === 0x2c) {
      this.#draw(data);
    } else {
      this.#parameters = [...this.#parameters, ...data.subarray(0, 4)].slice(0, 4);
      this.#configure();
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

  #start(code: number): void {
    this.#command = code;
    this.#parameters = [];
    switch (code) {
      case 0x01: {
        this.#is16Bit = false;
        this.#setPower(false, false);
        break;
      }
      case 0x10:
      case 0x11: {
        this.#setPower(code === 0x11, this.#enabled);
        break;
      }
      case 0x28:
      case 0x29: {
        this.#setPower(this.#awake, code === 0x29);
        break;
      }
      case 0x2c: {
        this.#openWindow();
        break;
      }
      default:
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
    if (this.#command === 0x2a) {
      this.#columns = addressRange(this.#parameters);
    } else if (this.#command === 0x2b) {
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

  #openWindow(): void {
    const width = rangeSize(this.#columns);
    const height = rangeSize(this.#rows);
    this.#cursor = 0;
    if (width !== this.#width || height !== this.#height) {
      this.#width = width;
      this.#height = height;
      this.#pixels = new Uint8Array(width * height * 2);
    }
  }

  /** Pixels in another format than 16-bit color are dropped. */
  #draw(data: Uint8Array): void {
    let rest = this.#is16Bit && this.#pixels.length > 0 ? data : data.subarray(0, 0);
    while (rest.length > 0) {
      const chunk = rest.subarray(0, this.#pixels.length - this.#cursor);
      this.#pixels.set(chunk, this.#cursor);
      this.#cursor = (this.#cursor + chunk.length) % this.#pixels.length;
      rest = rest.subarray(chunk.length);
      if (this.#cursor === 0) {
        this.#host?.showFrame(this.frame());
      }
    }
  }
}
