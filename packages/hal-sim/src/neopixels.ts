import type { NeoPixelOrder } from "@0xp/panio/hal";

import type { PinBank } from "./pins.ts";
import type { EmitEvent, NeoPixelSnapshot, NeoPixelStrip } from "./types.ts";

/** Pixels keep their last color until the next write, also when their pin is reused. */
export class NeoPixelStrips {
  readonly #strips = new Map<number, NeoPixelStrip>();
  readonly #pins: PinBank;
  readonly #emit: EmitEvent;

  constructor(pins: PinBank, emit: EmitEvent) {
    this.#pins = pins;
    this.#emit = emit;
  }

  show(pinId: number, pixels: Uint8Array, order: NeoPixelOrder): void {
    const strip = {
      pinId,
      pinName: this.#pins.name(pinId),
      order,
      pixels: Uint8Array.from(pixels),
    };
    this.#strips.set(pinId, strip);
    this.#emit({ type: "neopixel_frame", ...strip });
  }

  snapshot(): readonly NeoPixelSnapshot[] {
    return [...this.#strips.values()].map((strip) => ({ ...strip, pixels: [...strip.pixels] }));
  }
}
