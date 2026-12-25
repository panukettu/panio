import type { BoardManifest } from "@panio/boards";
import type { Hal } from "@panio/hal";

import { I2cBuses, SpiBuses, UartPorts } from "./buses.ts";
import { VirtualClock } from "./clock.ts";
import { EventStream } from "./event-stream.ts";
import { PinHal } from "./gpio.ts";
import { NeoPixelStrips } from "./neopixels.ts";
import { PinBank } from "./pins.ts";
import type { SimOptions } from "./types.ts";

/** Virtual hardware of one board: `hal` is the app's side of it, the rest is the outside world's. */
export class VirtualHardware {
  readonly manifest: BoardManifest;
  readonly clock: VirtualClock;
  readonly events: EventStream;
  readonly pins: PinBank;
  readonly strips: NeoPixelStrips;
  readonly i2c: I2cBuses;
  readonly spi: SpiBuses;
  readonly uart: UartPorts;
  readonly hal: Hal;

  constructor(manifest: BoardManifest, options: SimOptions) {
    const { clock = "stepped", speed = 1 } = options;
    this.manifest = manifest;
    this.clock = new VirtualClock({ mode: clock, speed });
    const { nowMs } = this.clock.hal;
    this.events = new EventStream(nowMs);
    const { emit } = this.events;
    this.pins = new PinBank(manifest, emit);
    this.strips = new NeoPixelStrips(this.pins, emit);
    this.i2c = new I2cBuses(manifest, this.pins, emit, options);
    this.spi = new SpiBuses(manifest, this.pins, emit, options);
    this.uart = new UartPorts(manifest, this.pins, emit, nowMs);
    this.hal = this.#createHal();
  }

  dispose(): void {
    this.clock.dispose();
    this.uart.dispose();
    this.events.dispose();
  }

  #createHal(): Hal {
    const { gpio, pwm, adc, neopixel } = new PinHal(
      this.manifest,
      this.pins,
      this.strips,
      this.events.emit,
    );
    const { clock, i2c, spi, uart } = this;
    return {
      clock: clock.hal,
      gpio,
      pwm,
      adc,
      i2c: i2c.hal,
      spi: spi.hal,
      uart: uart.hal,
      neopixel,
    };
  }
}
