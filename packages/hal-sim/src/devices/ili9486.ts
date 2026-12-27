import { VirtualColorPanel } from "./ili9341.ts";

export interface VirtualILI9486Options {
  readonly dcPinId: number;
}

/** 320x480 pixels. Takes commands of 8 bits. */
export class VirtualILI9486 extends VirtualColorPanel {
  readonly kind = "ili9486";

  constructor({ dcPinId }: VirtualILI9486Options) {
    super({ dcPinId, width: 320, height: 480 });
  }
}
