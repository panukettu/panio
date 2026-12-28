import type { DeviceHost, Mono1Frame, VirtualSpiDevice } from "../types.ts";

/** The controller drives up to 176 columns and 296 rows. */
const RAM_STRIDE = 22;
const RAM_ROWS = 296;

const DEEP_SLEEP = 0x10;
const SOFTWARE_RESET = 0x12;
const ACTIVATE = 0x20;
const UPDATE_SEQUENCE = 0x22;
const WRITE_RAM = 0x24;
const X_WINDOW = 0x44;
const Y_WINDOW = 0x45;
const X_COUNTER = 0x4e;
const Y_COUNTER = 0x4f;
/** Loads temperature and waveform, shows the RAM in display mode 1 and powers off. */
const FULL_REFRESH = 0xf7;

const RESET_US = 1000;
const REFRESH_US = 2_000_000;

export interface VirtualSSD1680Options {
  readonly dcPinId: number;
  /** 128 by default and at most. */
  readonly width?: number;
  /** 296 by default and at most. */
  readonly height?: number;
  /** Drives the BUSY line. */
  readonly setBusy?: (high: boolean) => void;
}

interface Window {
  readonly first: number;
  readonly last: number;
}

function requireSide(pixels: number, limit: number): void {
  if (!Number.isInteger(pixels) || pixels <= 0 || pixels > limit) {
    throw new RangeError(`a panel side must be an integer from 1 to ${limit}, not ${pixels}`);
  }
}

function word(parameters: readonly number[], index: number): number {
  return (parameters[index] ?? 0) | ((parameters[index + 1] ?? 0) << 8);
}

/**
 * Black and white e-paper whose counters go up along x first. It ignores commands while it is busy
 * or in deep sleep. A set pixel of the frame is black.
 */
export class VirtualSSD1680 implements VirtualSpiDevice {
  readonly kind = "ssd1680";
  readonly #dcPinId: number;
  readonly #width: number;
  readonly #height: number;
  readonly #setBusy: (high: boolean) => void;
  readonly #ram = new Uint8Array(RAM_STRIDE * RAM_ROWS).fill(0xff);
  #shown: Uint8Array;
  #host: DeviceHost | undefined;
  #command = 0;
  #parameters: number[] = [];
  #columns: Window = { first: 0, last: RAM_STRIDE - 1 };
  #rows: Window = { first: 0, last: RAM_ROWS - 1 };
  #column = 0;
  #row = 0;
  #sequence = 0;
  #isBusy = false;
  #isAsleep = false;
  #hasImage = false;
  /** Outdates what was scheduled before the last reset. */
  #resets = 0;

  constructor(options: VirtualSSD1680Options) {
    const { dcPinId, width = 128, height = 296, setBusy = () => undefined } = options;
    requireSide(width, 128);
    requireSide(height, RAM_ROWS);
    this.#dcPinId = dcPinId;
    this.#width = width;
    this.#height = height;
    this.#setBusy = setBusy;
    this.#shown = new Uint8Array(width * ((height + 7) >> 3));
  }

  connect(host: DeviceHost): void {
    this.#host = host;
  }

  transfer(data: Uint8Array): void {
    if (this.#isBusy || this.#isAsleep) {
      return;
    }
    if (this.#host?.readPin(this.#dcPinId) !== true) {
      for (const code of data) {
        this.#start(code);
      }
    } else if (this.#command === WRITE_RAM) {
      for (const byte of data) {
        this.#store(byte);
      }
    } else {
      this.#parameters.push(...data);
      this.#configure(this.#parameters);
    }
  }

  /** To be called when RST goes low: the only way out of deep sleep. The image stays. */
  reset(): void {
    this.#resets += 1;
    this.#isAsleep = false;
    this.#isBusy = false;
    this.#setBusy(false);
    this.#restoreDefaults();
  }

  frame(): Mono1Frame {
    return {
      format: "mono1",
      width: this.#width,
      height: this.#height,
      pixels: Uint8Array.from(this.#shown),
      displayOn: this.#hasImage,
      contrast: 0xff,
      inverted: true,
    };
  }

  snapshot() {
    return { kind: this.kind, busy: this.#isBusy, asleep: this.#isAsleep } as const;
  }

  #start(code: number): void {
    this.#command = code;
    this.#parameters = [];
    if (code === SOFTWARE_RESET) {
      this.#restoreDefaults();
      this.#occupy(RESET_US, () => undefined);
    } else if (code === ACTIVATE) {
      const shows = this.#sequence === FULL_REFRESH;
      this.#occupy(REFRESH_US, () => {
        if (shows) {
          this.#show();
        }
      });
    }
  }

  #restoreDefaults(): void {
    this.#columns = { first: 0, last: RAM_STRIDE - 1 };
    this.#rows = { first: 0, last: RAM_ROWS - 1 };
    this.#column = 0;
    this.#row = 0;
    this.#sequence = 0;
  }

  #occupy(durationUs: number, finish: () => void): void {
    const resets = this.#resets;
    this.#isBusy = true;
    this.#setBusy(true);
    this.#host?.schedule(durationUs, () => {
      if (resets === this.#resets) {
        this.#isBusy = false;
        this.#setBusy(false);
        finish();
      }
    });
  }

  /** Runs after each byte: values are complete once the last one has arrived. */
  #configure(parameters: readonly number[]): void {
    const [a = 0, b = 0] = parameters;
    switch (this.#command) {
      case X_WINDOW: {
        this.#columns = { first: a, last: Math.min(b, RAM_STRIDE - 1) };
        break;
      }
      case Y_WINDOW: {
        const last = Math.min(word(parameters, 2), RAM_ROWS - 1);
        this.#rows = { first: word(parameters, 0), last };
        break;
      }
      case X_COUNTER: {
        this.#column = a;
        break;
      }
      case Y_COUNTER: {
        this.#row = word(parameters, 0);
        break;
      }
      default: {
        this.#configurePower(a);
      }
    }
  }

  #configurePower(value: number): void {
    if (this.#command === UPDATE_SEQUENCE) {
      this.#sequence = value;
    } else if (this.#command === DEEP_SLEEP && value !== 0) {
      this.#isAsleep = true;
      this.#setBusy(true);
    }
  }

  #store(byte: number): void {
    this.#ram[this.#row * RAM_STRIDE + this.#column] = byte;
    if (this.#column !== this.#columns.last) {
      this.#column += 1;
      return;
    }
    this.#column = this.#columns.first;
    this.#row = this.#row === this.#rows.last ? this.#rows.first : this.#row + 1;
  }

  /** Turns rows with the leftmost pixel in the top bit into pages with the top one in the low bit. */
  #show(): void {
    const shown = new Uint8Array(this.#shown.length);
    for (let index = 0; index < this.#width * this.#height; index += 1) {
      const x = index % this.#width;
      const y = Math.floor(index / this.#width);
      const isWhite = ((this.#ram[y * RAM_STRIDE + (x >> 3)] ?? 0) & (0x80 >> (x & 7))) !== 0;
      const cell = (y >> 3) * this.#width + x;
      shown[cell] = (shown[cell] ?? 0) | (Number(!isWhite) << (y & 7));
    }
    this.#shown = shown;
    this.#hasImage = true;
    this.#host?.showFrame(this.frame());
  }
}
