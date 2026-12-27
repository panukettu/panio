import { type Result, type SpiBusRef, type SpiError, type u16, type u8, hz } from "@0xp/panio/hal";

import type { PanelCommand } from "../types.ts";
import { ColorPanel, type SpiPanelOptions, command } from "./ili9341.ts";

const POSITIVE_GAMMA: readonly u8[] = [
  0x0f, 0x1f, 0x1c, 0x0c, 0x0f, 0x08, 0x48, 0x98, 0x37, 0x0a, 0x13, 0x04, 0x11, 0x0d, 0x00,
];
const NEGATIVE_GAMMA: readonly u8[] = [
  0x0f, 0x32, 0x2e, 0x0b, 0x0d, 0x05, 0x47, 0x75, 0x37, 0x06, 0x10, 0x03, 0x24, 0x20, 0x00,
];

const INIT_COMMANDS: readonly PanelCommand[] = [
  { ...command(0x01), settleMs: 120 }, // software reset
  { ...command(0x11), settleMs: 120 }, // sleep out
  command(0x3a, 0x55), // 16-bit color
  command(0xc0, 0x0e, 0x0e), // power
  command(0xc1, 0x41, 0x00),
  command(0xc2, 0x55),
  command(0xc5, 0x00, 0x00, 0x00, 0x00), // VCOM
  command(0x36, 0x48), // MX | BGR: top-left origin
  command(0xb1, 0xa0, 0x11), // 62 Hz
  command(0xb4, 0x02), // 2-dot inversion
  command(0xb6, 0x02, 0x02, 0x3b), // 480 lines
  command(0xe0, ...POSITIVE_GAMMA),
  command(0xe1, ...NEGATIVE_GAMMA),
  { ...command(0x29), settleMs: 20 }, // display on
];

export interface ILI9486Options<W extends number, H extends number> extends SpiPanelOptions {
  /** 320 by default. */
  readonly width?: W;
  /** 480 by default, which takes 300 KiB. `flushRegion` fills the panel from a smaller canvas. */
  readonly height?: H;
}

/** Runs at 20 MHz by default. */
export class ILI9486<W extends number = 320, H extends number = 480> extends ColorPanel<
  W | 320,
  H | 480
> {
  constructor(bus: SpiBusRef, options: ILI9486Options<W, H>) {
    super(bus, options, {
      width: options.width ?? 320,
      height: options.height ?? 480,
      frequency: hz(20_000_000),
      rowsPerTransfer: 8,
      init: INIT_COMMANDS,
    });
  }

  /** Puts the top left corner of the canvas at `x` and `y` of the panel. */
  async flushRegion(x: u16, y: u16): Promise<Result<void, SpiError>> {
    return this.draw(x, y);
  }
}
