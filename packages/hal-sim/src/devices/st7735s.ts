import type { DeviceHost, Rgb565Frame, VirtualSpiDevice } from "../types.ts";
import { VirtualST7789, type VirtualST7789Options } from "./st7789.ts";

export type VirtualST7735SOptions = VirtualST7789Options;

/** Takes the commands of the ST7789, so the address window is the whole panel here as well. */
export class VirtualST7735S implements VirtualSpiDevice {
  readonly kind = "st7735s";
  readonly #panel: VirtualST7789;

  constructor({ dcPinId, width = 128, height = 160 }: VirtualST7735SOptions) {
    this.#panel = new VirtualST7789({ dcPinId, width, height });
  }

  get width(): number {
    return this.frame().width;
  }

  get height(): number {
    return this.frame().height;
  }

  connect(host: DeviceHost): void {
    this.#panel.connect(host);
  }

  transfer(data: Uint8Array): void {
    this.#panel.transfer(data);
  }

  frame(): Rgb565Frame {
    return this.#panel.frame();
  }

  snapshot() {
    return { kind: this.kind, ...this.frame() } as const;
  }
}
