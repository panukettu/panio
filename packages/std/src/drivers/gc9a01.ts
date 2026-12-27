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

const SIZE = 240;
/** Rows per transfer: other devices on the bus get their turn between two of them. */
const ROWS = 16;

export interface GC9A01Options<W extends number, H extends number> {
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly dc: Pin<number, "gpio">;
  readonly cs?: Pin<number, "spi_cs">;
  readonly rst?: Pin<number, "gpio">;
  /** 40 MHz by default. */
  readonly frequency?: Frequency;
  /** 240 by default. A smaller canvas covers the top left of the panel. */
  readonly width?: W;
  readonly height?: H;
}

function command(code: u8, ...data: readonly u8[]): PanelCommand {
  return { code, data: Uint8Array.from(data), settleMs: 0 };
}

/** The vendor's sequence, mostly undocumented. */
const INIT_COMMANDS: readonly PanelCommand[] = [
  command(0xef),
  command(0xeb, 0x14),
  command(0xfe), // inter register enable 1 and 2
  command(0xef),
  command(0xeb, 0x14),
  command(0x84, 0x40),
  command(0x85, 0xff),
  command(0x86, 0xff),
  command(0x87, 0xff),
  command(0x88, 0x0a),
  command(0x89, 0x21),
  command(0x8a, 0x00),
  command(0x8b, 0x80),
  command(0x8c, 0x01),
  command(0x8d, 0x01),
  command(0x8e, 0xff),
  command(0x8f, 0xff),
  command(0xb6, 0x00, 0x00),
  command(0x36, 0x48), // MX | BGR: top-left origin
  command(0x3a, 0x05), // 16-bit color
  command(0x90, 0x08, 0x08, 0x08, 0x08),
  command(0xbd, 0x06),
  command(0xbc, 0x00),
  command(0xff, 0x60, 0x01, 0x04),
  command(0xc3, 0x13), // voltage regulators
  command(0xc4, 0x13),
  command(0xc9, 0x22),
  command(0xbe, 0x11),
  command(0xe1, 0x10, 0x0e),
  command(0xdf, 0x21, 0x0c, 0x02),
  command(0xf0, 0x45, 0x09, 0x08, 0x08, 0x26, 0x2a), // gamma
  command(0xf1, 0x43, 0x70, 0x72, 0x36, 0x37, 0x6f),
  command(0xf2, 0x45, 0x09, 0x08, 0x08, 0x26, 0x2a),
  command(0xf3, 0x43, 0x70, 0x72, 0x36, 0x37, 0x6f),
  command(0xed, 0x1b, 0x0b),
  command(0xae, 0x77),
  command(0xcd, 0x63),
  command(0x70, 0x07, 0x07, 0x04, 0x0e, 0x0f, 0x09, 0x07, 0x08, 0x03),
  command(0xe8, 0x34), // frame rate
  command(0x62, 0x18, 0x0d, 0x71, 0xed, 0x70, 0x70, 0x18, 0x0f, 0x71, 0xef, 0x70, 0x70),
  command(0x63, 0x18, 0x11, 0x71, 0xf1, 0x70, 0x70, 0x18, 0x13, 0x71, 0xf3, 0x70, 0x70),
  command(0x64, 0x28, 0x29, 0xf1, 0x01, 0xf1, 0x00, 0x07),
  command(0x66, 0x3c, 0x00, 0xcd, 0x67, 0x45, 0x45, 0x10, 0x00, 0x00, 0x00),
  command(0x67, 0x00, 0x3c, 0x00, 0x00, 0x00, 0x01, 0x54, 0x10, 0x32, 0x98),
  command(0x74, 0x10, 0x85, 0x80, 0x00, 0x00, 0x4e, 0x00),
  command(0x98, 0x3e, 0x07),
  command(0x35, 0x00), // tearing effect line on
  command(0x21), // IPS panels are inverted
  { ...command(0x11), settleMs: 120 }, // sleep out
  { ...command(0x29), settleMs: 20 }, // display on
];

function addressRange(code: u8, size: u16): PanelCommand {
  const last = size - 1;
  return command(code, 0, 0, last >> 8, last & 0xff);
}

function requireSide(pixels: number): void {
  if (!Number.isInteger(pixels) || pixels <= 0) {
    throw new RangeError(`canvas sides must be positive integers, not ${pixels}`);
  }
}

/** A round panel: the glass shows a circle of the canvas. */
export class GC9A01<W extends number = 240, H extends number = 240> implements HalDevice {
  readonly canvas: Canvas<W | 240, H | 240, "rgb565">;
  readonly #bus: SpiBusRef;
  readonly #config: SpiConfig;
  readonly #dc: Pin<number, "gpio">;
  readonly #rst: Pin<number, "gpio"> | undefined;
  readonly #frame: readonly PanelCommand[];
  readonly #queue = new DeviceQueue<SpiError>("timeout");

  constructor(bus: SpiBusRef, options: GC9A01Options<W, H>) {
    const { sck, mosi, dc, cs, rst, frequency = hz(40_000_000) } = options;
    const { width = SIZE, height = SIZE } = options;
    requireSide(width);
    requireSide(height);
    this.canvas = new Canvas(width, height, "rgb565");
    this.#bus = bus;
    this.#config = { sck, mosi, frequency, mode: 0, ...(cs !== undefined ? { cs } : {}) };
    this.#dc = dc;
    this.#rst = rst;
    this.#frame = [
      addressRange(0x2a, width),
      addressRange(0x2b, height),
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
      return this.#sendAll(session, INIT_COMMANDS);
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
