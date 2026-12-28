import {
  type Hal,
  type Pin,
  type Result,
  type SpiBusRef,
  type SpiError,
  type u8,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import type { DeviceSession } from "../bus.ts";
import { Canvas } from "../gfx.ts";
import type { PanelCommand } from "../types.ts";
import { PLAIN_WIRE, SpiPanel, type SpiPanelOptions, command, requireSide } from "./ili9341.ts";

const POLL_MS = 5;
/** The panel gets 5 s to finish what keeps it busy. */
const MAX_POLLS = 1000;

export interface SSD1680Options<W extends number, H extends number> extends SpiPanelOptions {
  /** High while the panel is busy. */
  readonly busy: Pin<number, "gpio">;
  /** 128 by default. */
  readonly width?: W;
  /** 296 by default. */
  readonly height?: H;
}

function setupCommands(width: number, height: number): readonly PanelCommand[] {
  const last = height - 1;
  return [
    command(0x01, last & 0xff, last >> 8, 0x00), // gate lines - 1
    command(0x11, 0x03), // x and y count up, x first
    command(0x44, 0x00, (width - 1) >> 3), // RAM x window in bytes
    command(0x45, 0x00, 0x00, last & 0xff, last >> 8), // RAM y window
    command(0x3c, 0x05), // border
    command(0x21, 0x00, 0x80), // the glass starts at source 8
    command(0x18, 0x80), // internal temperature sensor
  ];
}

/** Black and white e-paper. Pixels of the canvas that are set are black. Runs at 4 MHz by default. */
export class SSD1680<W extends number = 128, H extends number = 296> extends SpiPanel {
  readonly canvas: Canvas<W | 128, H | 296>;
  readonly #busy: Pin<number, "gpio">;

  constructor(bus: SpiBusRef, options: SSD1680Options<W, H>) {
    const { width = 128, height = 296, busy } = options;
    requireSide(width, 128);
    requireSide(height, 296);
    const chunk = 8 * ((width + 7) >> 3);
    super(bus, options, { frequency: hz(4_000_000), chunk, wire: PLAIN_WIRE });
    this.canvas = new Canvas(width, height, "mono1");
    this.#busy = busy;
  }

  override attachHal(hal: Hal): void {
    super.attachHal(hal);
    hal.gpio.configure(this.#busy, "input");
  }

  /** Also wakes the panel from `sleep`, which takes a reset pin. */
  async init(): Promise<Result<void, SpiError>> {
    const { width, height } = this.canvas;
    return this.exclusive(async (session) => {
      await this.hardwareReset(session, 10);
      const reset = await this.#transmit(session, [{ ...command(0x12), settleMs: POLL_MS }]);
      return reset.ok ? this.#transmit(session, setupCommands(width, height)) : reset;
    });
  }

  /** Refreshes the whole panel, which takes seconds. */
  async flush(): Promise<Result<void, SpiError>> {
    return this.exclusive(async (session) => {
      const sent = await this.#transmit(session, [
        command(0x4e, 0x00), // RAM x counter
        command(0x4f, 0x00, 0x00), // RAM y counter
        { code: 0x24, data: this.#rows(), settleMs: 0 },
        command(0x22, 0xf7), // full refresh, then power off
        { ...command(0x20), settleMs: POLL_MS },
      ]);
      return sent.ok ? this.#awaitIdle(session) : sent;
    });
  }

  /** The panel keeps its image and ignores everything until the next `init`. */
  async sleep(): Promise<Result<void, SpiError>> {
    return this.exclusive(async (session) => this.#transmit(session, [command(0x10, 0x01)]));
  }

  /**
   * The panel ignores what it gets while it is busy. BUSY rises some time after a command that
   * keeps it busy, which therefore needs a pause before the next look at it.
   */
  async #transmit(
    session: DeviceSession,
    commands: readonly PanelCommand[],
  ): Promise<Result<void, SpiError>> {
    const idle = await this.#awaitIdle(session);
    return idle.ok ? this.sendAll(session, commands) : idle;
  }

  async #awaitIdle(session: DeviceSession): Promise<Result<void, SpiError>> {
    const { clock, gpio } = session.hal;
    for (let poll = 0; poll < MAX_POLLS && session.attached; poll += 1) {
      if (!gpio.read(this.#busy)) {
        return ok(undefined);
      }
      await clock.sleep(ms(POLL_MS));
    }
    return err("timeout");
  }

  /** The canvas as the rows of the panel: leftmost pixel in the top bit, 0 for black. */
  #rows(): Uint8Array {
    const { width, height } = this.canvas;
    const stride = (width + 7) >> 3;
    const rows = new Uint8Array(stride * height);
    for (let index = 0; index < rows.length; index += 1) {
      rows[index] = this.#cell((index % stride) * 8, Math.floor(index / stride));
    }
    return rows;
  }

  #cell(x: number, y: number): u8 {
    let cell = 0xff;
    for (let bit = 0; bit < 8; bit += 1) {
      cell &= ~((0x80 >> bit) * this.canvas.getPixel(x + bit, y));
    }
    return cell;
  }
}
