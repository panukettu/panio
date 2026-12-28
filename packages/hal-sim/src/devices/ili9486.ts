import { COLOR_16_BIT, COLOR_18_BIT, VirtualColorPanel } from "./ili9341.ts";

export interface VirtualILI9486Options {
  readonly dcPinId: number;
  /** `shift16` by default: a panel behind 16-bit shift registers. `spi8` is a bare one. */
  readonly busMode?: "shift16" | "spi8";
}

/** 320x480 pixels, of 16 bits on the parallel bus and of 18 bits on SPI. */
export class VirtualILI9486 extends VirtualColorPanel {
  readonly kind = "ili9486";

  constructor({ dcPinId, busMode = "shift16" }: VirtualILI9486Options) {
    const isWide = busMode === "shift16";
    const colorFormats = [isWide ? COLOR_16_BIT : COLOR_18_BIT];
    super({ dcPinId, width: 320, height: 480, colorFormats, isWide });
  }
}
