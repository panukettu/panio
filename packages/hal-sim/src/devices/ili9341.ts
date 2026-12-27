import type { DeviceHost, Rgb565Frame, VirtualSpiDevice } from "../types.ts";

const BYTES_PER_PIXEL = 2;
/** The low bits of COLMOD select the format on the wire. */
const COLOR_FORMAT_MASK = 0x07;
const COLOR_16_BIT = 0x05;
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
}

interface AddressRange {
  readonly first: number;
  readonly size: number;
}

function addressRange([a = 0, b = 0, c = 0, d = 0]: readonly number[]): AddressRange {
  const first = (a << 8) | b;
  return { first, size: Math.max(0, ((c << 8) | d) - first + 1) };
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
  readonly #pixels: Uint8Array;
  #host: DeviceHost | undefined;
  #command = 0;
  #parameters: number[] = [];
  #columns: AddressRange;
  #rows: AddressRange;
  /** Bytes written to the window since RAMWR was last sent. */
  #cursor = 0;
  #is16Bit = false;
  #awake = false;
  #enabled = false;

  constructor({ dcPinId, width, height }: PanelOptions) {
    this.#dcPinId = dcPinId;
    this.#width = width;
    this.#height = height;
    this.#pixels = new Uint8Array(width * height * BYTES_PER_PIXEL);
    this.#columns = { first: 0, size: width };
    this.#rows = { first: 0, size: height };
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
      width: this.#width,
      height: this.#height,
      pixels: Uint8Array.from(this.#pixels),
      displayOn: this.#awake && this.#enabled,
    };
  }

  #start(code: number): void {
    this.#command = code;
    this.#parameters = [];
    if (code === WRITE_PIXELS) {
      this.#cursor = 0;
    } else if (code === SOFTWARE_RESET) {
      this.#reset();
    } else if (code === SLEEP_IN || code === SLEEP_OUT) {
      this.#setPower(code === SLEEP_OUT, this.#enabled);
    } else if (code === DISPLAY_OFF || code === DISPLAY_ON) {
      this.#setPower(this.#awake, code === DISPLAY_ON);
    }
  }

  #reset(): void {
    this.#is16Bit = false;
    this.#columns = { first: 0, size: this.#width };
    this.#rows = { first: 0, size: this.#height };
    this.#setPower(false, false);
  }

  #configure(): void {
    const [format = 0] = this.#parameters;
    if (this.#command === COLOR_FORMAT) {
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
    super({ dcPinId, width: 240, height: 320 });
  }
}
