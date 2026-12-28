import {
  type Frequency,
  type Hal,
  type Pin,
  type Result,
  type SpiBusRef,
  type SpiConfig,
  type SpiError,
  type bool,
  type u16,
  type u8,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue, type DeviceSession } from "../bus.ts";
import { Canvas } from "../gfx.ts";
import type { HalDevice, PanelCommand } from "../types.ts";

const WIDTH = 128;
const HEIGHT = 160;
const RAM_WIDTH = 132;
const RAM_HEIGHT = 162;
/** Rows per transfer: other devices on the bus get their turn between two of them. */
const ROWS = 16;
const MADCTL = 0x36;
const GAMMA_POSITIVE: readonly u8[] = [
  0x02, 0x1c, 0x07, 0x12, 0x37, 0x32, 0x29, 0x2d, 0x29, 0x25, 0x2b, 0x39, 0x00, 0x01, 0x03, 0x10,
];
const GAMMA_NEGATIVE: readonly u8[] = [
  0x03, 0x1d, 0x07, 0x06, 0x2e, 0x2c, 0x29, 0x2d, 0x2e, 0x2e, 0x37, 0x3f, 0x00, 0x00, 0x02, 0x10,
];
/** MY | MX: top-left origin. */
const MADCTL_ORIGIN = 0xc0;
const MADCTL_BGR = 0x08;

export interface ST7735SOptions<W extends number, H extends number> {
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly dc: Pin<number, "gpio">;
  readonly cs?: Pin<number, "spi_cs">;
  readonly rst?: Pin<number, "gpio">;
  /** 15 MHz by default. */
  readonly frequency?: Frequency;
  /** 128 by default. */
  readonly width?: W;
  /** 160 by default. */
  readonly height?: H;
  /** First column of the glass in the RAM: 0 for red and black tabs, 2 for green ones. */
  readonly xOffset?: u8;
  /** First row of the glass in the RAM: 0 for red and black tabs, 1 for green ones. */
  readonly yOffset?: u8;
  /** For panels that show red as blue. */
  readonly bgr?: bool;
}

function command(code: u8, ...data: readonly u8[]): PanelCommand {
  return { code, data: Uint8Array.from(data), settleMs: 0 };
}

function pause(code: u8, settleMs: number): PanelCommand {
  return { ...command(code), settleMs };
}

function initCommands(bgr: bool): readonly PanelCommand[] {
  return [
    pause(0x01, 150), // software reset
    pause(0x11, 120), // sleep out
    command(0xb1, 0x01, 0x2c, 0x2d), // frame rate: normal, idle and partial mode
    command(0xb2, 0x01, 0x2c, 0x2d),
    command(0xb3, 0x01, 0x2c, 0x2d, 0x01, 0x2c, 0x2d),
    command(0xb4, 0x07), // no inversion
    command(0xc0, 0xa2, 0x02, 0x84), // power
    command(0xc1, 0xc5),
    command(0xc2, 0x0a, 0x00),
    command(0xc3, 0x8a, 0x2a),
    command(0xc4, 0x8a, 0xee),
    command(0xc5, 0x0e), // VCOM
    command(0x20),
    command(MADCTL, MADCTL_ORIGIN | (bgr ? MADCTL_BGR : 0)),
    command(0x3a, 0x05), // 16-bit color
    command(0xe0, ...GAMMA_POSITIVE),
    command(0xe1, ...GAMMA_NEGATIVE),
    pause(0x13, 10), // normal display mode
    pause(0x29, 100), // display on
  ];
}

function addressRange(code: u8, first: u8, size: u16): PanelCommand {
  const last = first + size - 1;
  return command(code, 0, first, last >> 8, last & 0xff);
}

function requireSide(pixels: number, offset: u8, limit: number): void {
  if (
    !Number.isInteger(pixels) ||
    !Number.isInteger(offset) ||
    pixels <= 0 ||
    offset < 0 ||
    offset + pixels > limit
  ) {
    throw new RangeError(
      `ST7735S window of ${pixels} pixels at ${offset} must fit in ${limit} pixels`,
    );
  }
}

export class ST7735S<W extends number = 128, H extends number = 160> implements HalDevice {
  readonly canvas: Canvas<W | 128, H | 160, "rgb565">;
  readonly #bus: SpiBusRef;
  readonly #config: SpiConfig;
  readonly #dc: Pin<number, "gpio">;
  readonly #rst: Pin<number, "gpio"> | undefined;
  readonly #init: readonly PanelCommand[];
  readonly #frame: readonly PanelCommand[];
  readonly #queue = new DeviceQueue<SpiError>("timeout");

  constructor(bus: SpiBusRef, options: ST7735SOptions<W, H>) {
    const { sck, mosi, dc, cs, rst, frequency = hz(15_000_000), bgr = false } = options;
    const { width = WIDTH, height = HEIGHT, xOffset = 0, yOffset = 0 } = options;
    requireSide(width, xOffset, RAM_WIDTH);
    requireSide(height, yOffset, RAM_HEIGHT);
    this.canvas = new Canvas(width, height, "rgb565");
    this.#bus = bus;
    this.#config = { sck, mosi, frequency, mode: 0, ...(cs !== undefined ? { cs } : {}) };
    this.#dc = dc;
    this.#rst = rst;
    this.#init = initCommands(bgr);
    this.#frame = [
      addressRange(0x2a, xOffset, width),
      addressRange(0x2b, yOffset, height),
      { code: 0x2c, data: this.canvas.raw(), settleMs: 0 },
    ];
  }

  attachHal(hal: Hal): void {
    this.#queue.attach(hal);
    hal.spi.configure(this.#bus, this.#config);
    hal.gpio.configure(this.#dc, "output");
    if (this.#rst !== undefined) {
      hal.gpio.configure(this.#rst, "output");
    }
  }

  detachHal(): void {
    this.#queue.detach();
  }

  async init(): Promise<Result<void, SpiError>> {
    return this.#queue.run(async (session) => {
      await this.#hardwareReset(session);
      return this.#sendAll(session, this.#init);
    });
  }

  async flush(): Promise<Result<void, SpiError>> {
    return this.#queue.run(async (session) => this.#sendAll(session, this.#frame));
  }

  async #hardwareReset(session: DeviceSession): Promise<void> {
    if (this.#rst === undefined) {
      return;
    }
    const { gpio, clock } = session.hal;
    gpio.write(this.#rst, false);
    await clock.sleep(ms(10));
    if (!session.attached) {
      return;
    }
    gpio.write(this.#rst, true);
    await clock.sleep(ms(120));
  }

  async #sendAll(
    session: DeviceSession,
    commands: readonly PanelCommand[],
  ): Promise<Result<void, SpiError>> {
    for (const { code, data, settleMs } of commands) {
      const sent = await this.#send(session, code, data);
      if (!sent.ok) {
        return sent;
      }
      if (settleMs > 0) {
        await session.hal.clock.sleep(ms(settleMs));
      }
    }
    return ok(undefined);
  }

  async #send(session: DeviceSession, code: u8, data: Uint8Array): Promise<Result<void, SpiError>> {
    const size = ROWS * this.canvas.width * 2;
    let sent = await this.#write(session, false, Uint8Array.of(code));
    for (let start = 0; sent.ok && start < data.length; start += size) {
      sent = await this.#write(session, true, data.subarray(start, start + size));
    }
    return sent;
  }

  /** dc low selects the command register. Other devices may have configured the bus since. */
  async #write(
    { hal, attached }: DeviceSession,
    isData: bool,
    bytes: Uint8Array,
  ): Promise<Result<void, SpiError>> {
    if (!attached) {
      return err("timeout");
    }
    hal.spi.configure(this.#bus, this.#config);
    hal.gpio.write(this.#dc, isData);
    return hal.spi.write(this.#bus, bytes);
  }
}
