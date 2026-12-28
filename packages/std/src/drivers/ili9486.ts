import {
  type Result,
  type SpiBusRef,
  type SpiError,
  type u16,
  type u8,
  err,
  hz,
} from "@0xp/panio/hal";

import type { PanelCommand } from "../types.ts";
import {
  ColorPanel,
  PLAIN_WIRE,
  type PanelWire,
  type SpiPanelOptions,
  command,
} from "./ili9341.ts";

const MAX_WIDTH = 320;
const MAX_HEIGHT = 480;

const POSITIVE_GAMMA: readonly u8[] = [
  0x0f, 0x1f, 0x1c, 0x0c, 0x0f, 0x08, 0x48, 0x98, 0x37, 0x0a, 0x13, 0x04, 0x11, 0x0d, 0x00,
];
const NEGATIVE_GAMMA: readonly u8[] = [
  0x0f, 0x32, 0x2e, 0x0b, 0x0d, 0x05, 0x47, 0x75, 0x37, 0x06, 0x10, 0x03, 0x24, 0x20, 0x00,
];

/**
 * VGH - DDVDH damages the chip from 8 V on. It is 3 * VCI1 with BT 4: 7.8 V when VC 6 regulates
 * VCI1 to 2.6 V, more when VCI1 follows the supply. Sleep out starts the step-up circuits, so it
 * comes after their settings.
 */
function initCommands(colorFormat: u8): readonly PanelCommand[] {
  return [
    { ...command(0x01), settleMs: 120 }, // software reset
    command(0xc0, 0x0e, 0x0e), // gamma voltages of 4.44 V
    command(0xc1, 0x44, 0x06), // BT 4, VC 6
    command(0xc2, 0x55),
    command(0xc5, 0x00, 0x00, 0x00, 0x00), // VCOM
    command(0x3a, colorFormat),
    command(0x36, 0x48), // MX | BGR: top-left origin
    command(0xb1, 0xa0, 0x11), // 62 Hz
    command(0xb4, 0x02), // 2-dot inversion
    command(0xb6, 0x02, 0x02, 0x3b), // 480 lines
    command(0xe0, ...POSITIVE_GAMMA),
    command(0xe1, ...NEGATIVE_GAMMA),
    { ...command(0x11), settleMs: 120 }, // sleep out
    { ...command(0x29), settleMs: 20 }, // display on
  ];
}

/** Each byte becomes the lower half of a 16-bit word. */
function widen(bytes: Uint8Array): Uint8Array {
  const words = new Uint8Array(bytes.length * 2);
  for (const [index, byte] of bytes.entries()) {
    words[2 * index + 1] = byte;
  }
  return words;
}

/** RGB565 to RGB666 in three bytes, whose top bits hold a color each. */
function expand(rgb565: Uint8Array): Uint8Array {
  const rgb666 = new Uint8Array((rgb565.length / 2) * 3);
  for (let pixel = 0; pixel < rgb565.length / 2; pixel += 1) {
    const color = ((rgb565[2 * pixel] ?? 0) << 8) | (rgb565[2 * pixel + 1] ?? 0);
    rgb666.set([(color >> 8) & 0xf8, (color >> 3) & 0xfc, (color << 3) & 0xf8], 3 * pixel);
  }
  return rgb666;
}

export type ILI9486BusMode = "shift16" | "spi8";

interface BusModeSpec {
  readonly wire: PanelWire;
  readonly rowsPerTransfer: number;
  readonly init: readonly PanelCommand[];
}

/** The chip takes 16 bits per pixel on its parallel bus only, and 18 bits on SPI. */
const BUS_MODES: Readonly<Record<ILI9486BusMode, BusModeSpec>> = {
  shift16: {
    wire: { ...PLAIN_WIRE, control: widen },
    rowsPerTransfer: 8,
    init: initCommands(0x55),
  },
  spi8: { wire: { ...PLAIN_WIRE, pixels: expand }, rowsPerTransfer: 1, init: initCommands(0x66) },
};

export interface ILI9486Options<W extends number, H extends number> extends SpiPanelOptions {
  /** 320 by default. */
  readonly width?: W;
  /** 480 by default, which takes 300 KiB. `flushRegion` fills the panel from a smaller canvas. */
  readonly height?: H;
  /**
   * `shift16` by default: 16-bit shift registers feed the parallel bus of the chip, like on the
   * Waveshare RASPILCD3.5B. `spi8` is the 4-wire SPI of the chip itself.
   */
  readonly busMode?: ILI9486BusMode;
}

function fits(first: number, size: number, limit: number): boolean {
  return Number.isInteger(first) && first >= 0 && first + size <= limit;
}

/** Runs at 15 MHz by default, the most that the datasheet allows. */
export class ILI9486<W extends number = 320, H extends number = 480> extends ColorPanel<
  W | 320,
  H | 480
> {
  constructor(bus: SpiBusRef, options: ILI9486Options<W, H>) {
    super(bus, options, {
      width: options.width ?? MAX_WIDTH,
      height: options.height ?? MAX_HEIGHT,
      maxWidth: MAX_WIDTH,
      maxHeight: MAX_HEIGHT,
      frequency: hz(15_000_000),
      ...BUS_MODES[options.busMode ?? "shift16"],
    });
  }

  /** Puts the top left corner of the canvas at `x` and `y`. All of it has to be on the panel. */
  async flushRegion(x: u16, y: u16): Promise<Result<void, SpiError | "invalid_region">> {
    const { width, height } = this.canvas;
    const isInside = fits(x, width, MAX_WIDTH) && fits(y, height, MAX_HEIGHT);
    return isInside ? this.draw(x, y) : err("invalid_region");
  }
}
