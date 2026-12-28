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

export interface SpiPanelOptions {
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly dc: Pin<number, "gpio">;
  readonly cs?: Pin<number, "spi_cs">;
  readonly rst?: Pin<number, "gpio">;
  readonly frequency?: Frequency;
}

/** What the panel gets on the wire. */
export interface PanelWire {
  /** For a command or its arguments. */
  readonly control: (bytes: Uint8Array) => Uint8Array;
  /** For RGB565 pixels of the canvas. */
  readonly pixels: (bytes: Uint8Array) => Uint8Array;
}

interface SpiPanelSpec {
  readonly frequency: Frequency;
  /** Most bytes per transfer: other devices on the bus get their turn between two of them. */
  readonly chunk: number;
  readonly wire: PanelWire;
}

function unchanged(bytes: Uint8Array): Uint8Array {
  return bytes;
}

export const PLAIN_WIRE: PanelWire = { control: unchanged, pixels: unchanged };

const WRITE_PIXELS = 0x2c;

export function command(code: u8, ...data: readonly u8[]): PanelCommand {
  return { code, data: Uint8Array.from(data), settleMs: 0 };
}

export function requireSide(pixels: number, limit: number): void {
  if (!Number.isInteger(pixels) || pixels <= 0 || pixels > limit) {
    throw new RangeError(`a canvas side must be an integer from 1 to ${limit}, not ${pixels}`);
  }
}

export function requireFrequency(frequency: Frequency): void {
  if (!Number.isInteger(frequency.hz) || frequency.hz <= 0) {
    throw new RangeError(`an SPI frequency must be a positive integer, not ${frequency.hz} Hz`);
  }
}

/** What the panels on SPI with a DC pin share. Not part of the app API. */
export abstract class SpiPanel implements HalDevice {
  readonly #bus: SpiBusRef;
  readonly #config: SpiConfig;
  readonly #dc: Pin<number, "gpio">;
  readonly #rst: Pin<number, "gpio"> | undefined;
  readonly #chunk: number;
  readonly #wire: PanelWire;
  readonly #queue = new DeviceQueue<SpiError>("timeout");

  constructor(bus: SpiBusRef, options: SpiPanelOptions, spec: SpiPanelSpec) {
    const { sck, mosi, dc, cs, rst, frequency = spec.frequency } = options;
    requireFrequency(frequency);
    this.#bus = bus;
    this.#config = { sck, mosi, frequency, mode: 0, ...(cs !== undefined ? { cs } : {}) };
    this.#dc = dc;
    this.#rst = rst;
    this.#chunk = spec.chunk;
    this.#wire = spec.wire;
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

  /** Operations of the panel run one at a time. */
  protected async exclusive(
    operate: (session: DeviceSession) => Promise<Result<void, SpiError>>,
  ): Promise<Result<void, SpiError>> {
    return this.#queue.run(operate);
  }

  protected async hardwareReset(session: DeviceSession, settleMs: number): Promise<void> {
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
    await clock.sleep(ms(settleMs));
  }

  protected async sendAll(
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
    const { control, pixels } = this.#wire;
    const encode = code === WRITE_PIXELS ? pixels : control;
    let sent = await this.#write(session, false, control(Uint8Array.of(code)));
    for (let start = 0; sent.ok && start < data.length; start += this.#chunk) {
      sent = await this.#write(session, true, encode(data.subarray(start, start + this.#chunk)));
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

function addressRange(code: u8, first: u16, size: u16): PanelCommand {
  const last = first + size - 1;
  return command(code, first >> 8, first & 0xff, last >> 8, last & 0xff);
}

export interface ColorPanelSpec<W extends number, H extends number> {
  readonly width: W;
  readonly height: H;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly frequency: Frequency;
  readonly rowsPerTransfer: number;
  readonly wire: PanelWire;
  readonly init: readonly PanelCommand[];
}

/** RGB565 panels with the MIPI command set. Not part of the app API. */
export abstract class ColorPanel<W extends number, H extends number> extends SpiPanel {
  readonly canvas: Canvas<W, H, "rgb565">;
  readonly #init: readonly PanelCommand[];

  constructor(bus: SpiBusRef, options: SpiPanelOptions, spec: ColorPanelSpec<W, H>) {
    const { width, height, frequency, rowsPerTransfer, wire, init } = spec;
    requireSide(width, spec.maxWidth);
    requireSide(height, spec.maxHeight);
    super(bus, options, { frequency, chunk: rowsPerTransfer * width * 2, wire });
    this.canvas = new Canvas<W, H, "rgb565">(width, height, "rgb565");
    this.#init = init;
  }

  async init(): Promise<Result<void, SpiError>> {
    return this.exclusive(async (session) => {
      await this.hardwareReset(session, 120);
      return this.sendAll(session, this.#init);
    });
  }

  async flush(): Promise<Result<void, SpiError>> {
    return this.draw(0, 0);
  }

  /** Puts the top left corner of the canvas at `x` and `y`. */
  protected async draw(x: u16, y: u16): Promise<Result<void, SpiError>> {
    const { width, height } = this.canvas;
    const frame = [
      addressRange(0x2a, x, width),
      addressRange(0x2b, y, height),
      { code: WRITE_PIXELS, data: this.canvas.raw(), settleMs: 0 },
    ];
    return this.exclusive(async (session) => this.sendAll(session, frame));
  }
}

const POSITIVE_GAMMA: readonly u8[] = [
  0x0f, 0x31, 0x2b, 0x0c, 0x0e, 0x08, 0x4e, 0xf1, 0x37, 0x07, 0x10, 0x03, 0x0e, 0x09, 0x00,
];
const NEGATIVE_GAMMA: readonly u8[] = [
  0x00, 0x0e, 0x14, 0x03, 0x11, 0x07, 0x31, 0xc1, 0x48, 0x08, 0x0f, 0x0c, 0x31, 0x36, 0x0f,
];

const INIT_COMMANDS: readonly PanelCommand[] = [
  command(0xef, 0x03, 0x80, 0x02),
  command(0xcf, 0x00, 0xc1, 0x30), // power control B
  command(0xed, 0x64, 0x03, 0x12, 0x81), // power on sequence
  command(0xe8, 0x85, 0x00, 0x78), // driver timing A
  command(0xcb, 0x39, 0x2c, 0x00, 0x34, 0x02), // power control A
  command(0xf7, 0x20), // pump ratio
  command(0xea, 0x00, 0x00), // driver timing B
  command(0xc0, 0x23), // GVDD 4.6 V
  command(0xc1, 0x10),
  command(0xc5, 0x3e, 0x28), // VCOM
  command(0xc7, 0x86),
  command(0x36, 0x48), // MX | BGR: top-left origin
  command(0x3a, 0x55), // 16-bit color
  command(0xb1, 0x00, 0x18), // 79 Hz
  command(0xb6, 0x08, 0x82, 0x27), // 320 lines
  command(0xf2, 0x00), // 3-gamma off
  command(0x26, 0x01),
  command(0xe0, ...POSITIVE_GAMMA),
  command(0xe1, ...NEGATIVE_GAMMA),
  { ...command(0x11), settleMs: 120 }, // sleep out
  { ...command(0x29), settleMs: 20 }, // display on
];

export interface ILI9341Options<W extends number, H extends number> extends SpiPanelOptions {
  /** 240 by default. A smaller canvas covers the top left of the panel. */
  readonly width?: W;
  /** 320 by default. */
  readonly height?: H;
}

/** Runs at 10 MHz by default, the most that the datasheet allows. */
export class ILI9341<W extends number = 240, H extends number = 320> extends ColorPanel<
  W | 240,
  H | 320
> {
  constructor(bus: SpiBusRef, options: ILI9341Options<W, H>) {
    super(bus, options, {
      width: options.width ?? 240,
      height: options.height ?? 320,
      maxWidth: 240,
      maxHeight: 320,
      frequency: hz(10_000_000),
      rowsPerTransfer: 16,
      wire: PLAIN_WIRE,
      init: INIT_COMMANDS,
    });
  }
}
