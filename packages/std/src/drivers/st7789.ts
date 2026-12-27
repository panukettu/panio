import {
  type Hal,
  type Pin,
  type Result,
  type SpiBusRef,
  type SpiConfig,
  type SpiError,
  type bool,
  type u16,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import { Canvas } from "../gfx.ts";
import type { HalDevice, PanelCommand, ST7789Options } from "../types.ts";

export type { ST7789Options } from "../types.ts";

const NO_DATA = new Uint8Array();

const INIT_COMMANDS: readonly PanelCommand[] = [
  { code: 0x01, data: NO_DATA, settleMs: 150 }, // software reset
  { code: 0x11, data: NO_DATA, settleMs: 10 }, // sleep out
  { code: 0x3a, data: Uint8Array.of(0x55), settleMs: 0 }, // 16-bit color
  { code: 0x36, data: Uint8Array.of(0x00), settleMs: 0 }, // RGB, top-left origin
  { code: 0x21, data: NO_DATA, settleMs: 0 }, // IPS panels are inverted
  { code: 0x13, data: NO_DATA, settleMs: 0 }, // normal display mode
  { code: 0x29, data: NO_DATA, settleMs: 10 }, // display on
];

function addressRange(code: number, first: u16, size: u16): PanelCommand {
  const last = first + size - 1;
  const data = Uint8Array.of(first >> 8, first & 0xff, last >> 8, last & 0xff);
  return { code, data, settleMs: 0 };
}

function spiConfig(options: ST7789Options<number, number>): SpiConfig {
  const { sck, mosi, cs, frequency = hz(40_000_000), mode = 3 } = options;
  return { sck, mosi, frequency, mode, ...(cs !== undefined ? { cs } : {}) };
}

export class ST7789<W extends number = 240, H extends number = 240> implements HalDevice {
  readonly canvas: Canvas<W, H, "rgb565">;
  readonly #bus: SpiBusRef;
  readonly #config: SpiConfig;
  readonly #dc: Pin<number, "gpio">;
  readonly #rst: Pin<number, "gpio"> | undefined;
  readonly #bl: Pin<number, "gpio"> | undefined;
  readonly #frame: readonly PanelCommand[];
  #hal: Hal | undefined;

  constructor(bus: SpiBusRef, options: ST7789Options<W, H>) {
    const { width, height, xOffset = 0, yOffset = 0 } = options;
    this.canvas = new Canvas(width, height, "rgb565");
    this.#bus = bus;
    this.#config = spiConfig(options);
    this.#dc = options.dc;
    this.#rst = options.rst;
    this.#bl = options.bl;
    this.#frame = [
      addressRange(0x2a, xOffset, width),
      addressRange(0x2b, yOffset, height),
      { code: 0x2c, data: this.canvas.raw(), settleMs: 0 },
    ];
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
    hal.spi.configure(this.#bus, this.#config);
    for (const pin of [this.#dc, this.#rst, this.#bl]) {
      if (pin !== undefined) {
        hal.gpio.configure(pin, "output");
      }
    }
    this.setBacklight(false);
  }

  detachHal(): void {
    this.#hal = undefined;
  }

  async init(): Promise<Result<void, SpiError>> {
    await this.#hardwareReset();
    const started = await this.#sendAll(INIT_COMMANDS);
    if (started.ok) {
      this.setBacklight(true);
    }
    return started;
  }

  async flush(): Promise<Result<void, SpiError>> {
    return this.#sendAll(this.#frame);
  }

  setBacklight(on: bool): void {
    if (this.#bl !== undefined) {
      this.#hal?.gpio.write(this.#bl, on);
    }
  }

  async #hardwareReset(): Promise<void> {
    if (this.#hal === undefined || this.#rst === undefined) {
      return;
    }
    const { gpio, clock } = this.#hal;
    gpio.write(this.#rst, false);
    await clock.sleep(ms(10));
    gpio.write(this.#rst, true);
    await clock.sleep(ms(120));
  }

  async #sendAll(commands: readonly PanelCommand[]): Promise<Result<void, SpiError>> {
    for (const command of commands) {
      const sent = await this.#send(command);
      if (!sent.ok) {
        return sent;
      }
    }
    return ok(undefined);
  }

  async #send({ code, data, settleMs }: PanelCommand): Promise<Result<void, SpiError>> {
    if (this.#hal === undefined) {
      return err("timeout");
    }
    const hal = this.#hal;
    let sent = await this.#write(hal, false, Uint8Array.of(code));
    if (sent.ok && data.length > 0) {
      sent = await this.#write(hal, true, data);
    }
    if (sent.ok && settleMs > 0) {
      await hal.clock.sleep(ms(settleMs));
    }
    return sent;
  }

  /** dc low selects the command register. Other devices may have configured the bus since. */
  async #write(
    { gpio, spi }: Hal,
    isData: bool,
    bytes: Uint8Array,
  ): Promise<Result<void, SpiError>> {
    spi.configure(this.#bus, this.#config);
    gpio.write(this.#dc, isData);
    return spi.write(this.#bus, bytes);
  }
}
