import {
  Bytes,
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type bool,
  type u8,
  err,
  hz,
  ok,
} from "@0xp/panio/hal";

import { Canvas } from "../gfx.ts";
import type { HalDevice, SSD1306Options } from "../types.ts";

export type { SSD1306Options } from "../types.ts";

const COMMAND_STREAM = 0x00;
const DATA_STREAM = 0x40;
const CONTROLLER_COLUMNS = 128;

function initSequence(width: number, height: number): Uint8Array {
  const comPins = width > 2 * height ? 0x02 : 0x12;
  const internalIref = width === 72 && height === 40 ? [0xad, 0x30] : [];
  return Uint8Array.of(
    COMMAND_STREAM,
    0xae, // display off
    0xd5, // clock divider
    0x80,
    0xa8, // multiplex ratio
    height - 1,
    0xd3, // vertical offset
    0x00,
    0x40, // start line 0
    0x8d, // charge pump on
    0x14,
    0x20, // horizontal addressing
    0x00,
    0xa1, // column 0 at the left
    0xc8, // row 0 at the top
    0xda, // COM pin layout
    comPins,
    0x81, // contrast
    0xcf,
    0xd9, // pre-charge period
    0xf1,
    0xdb, // VCOMH level
    0x40,
    0xa4, // show RAM
    0xa6, // not inverted
    0x2e, // scrolling off
    ...internalIref, // the 0.42" glass has no IREF resistor
    0xaf, // display on
  );
}

export class SSD1306<W extends number = 128, H extends number = 64> implements HalDevice {
  readonly canvas: Canvas<W, H>;
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #page: Bytes<number>;
  #hal: Hal | undefined;

  constructor(bus: I2cBusRef, options: SSD1306Options<W, H>) {
    const { sda, scl, width, height, address = 0x3c, frequency = hz(400_000) } = options;
    this.canvas = new Canvas(width, height, "mono1");
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
    this.#page = new Bytes(1 + width);
    this.#page.set(0, DATA_STREAM);
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  async init(): Promise<Result<void, I2cError>> {
    return this.#write(initSequence(this.canvas.width, this.canvas.height));
  }

  async flush(): Promise<Result<void, I2cError>> {
    const { width, height } = this.canvas;
    const pages = (height + 7) >> 3;
    const windowed = await this.#selectWindow(width, pages);
    if (!windowed.ok) {
      return windowed;
    }
    for (let page = 0; page < pages; page += 1) {
      const sent = await this.#writePage(page * width, width);
      if (!sent.ok) {
        return sent;
      }
    }
    return ok(undefined);
  }

  async setContrast(value: u8): Promise<Result<void, I2cError>> {
    return this.#write(Uint8Array.of(COMMAND_STREAM, 0x81, value));
  }

  async setDisplayOn(on: bool): Promise<Result<void, I2cError>> {
    return this.#write(Uint8Array.of(COMMAND_STREAM, on ? 0xaf : 0xae));
  }

  /** Panels narrower than the controller are wired to its center columns. */
  async #selectWindow(width: number, pages: number): Promise<Result<void, I2cError>> {
    const first = (CONTROLLER_COLUMNS - width) >> 1;
    const last = first + width - 1;
    return this.#write(Uint8Array.of(COMMAND_STREAM, 0x21, first, last, 0x22, 0, pages - 1));
  }

  async #writePage(offset: number, width: number): Promise<Result<void, I2cError>> {
    this.#page.copyFrom(this.canvas.raw().subarray(offset, offset + width), 1);
    return this.#write(this.#page.raw());
  }

  async #write(data: Uint8Array): Promise<Result<void, I2cError>> {
    if (this.#hal === undefined) {
      return err("bus_error");
    }
    return this.#hal.i2c.write(this.#bus, this.#address, data);
  }
}
