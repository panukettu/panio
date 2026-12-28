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
  createPin,
  err,
  hz,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue, type DeviceSession } from "../bus.ts";
import type { HalDevice } from "../types.ts";

/**
 * Z1, Z2, then three samples of X and of Y. The low bits of the Z commands disable PENIRQ, those of
 * the last command enable it again.
 */
const COMMANDS: readonly u8[] = [0xb1, 0xc1, 0xd0, 0xd0, 0xd0, 0x90, 0x90, 0x90];
const FULL_SCALE = 4095;

export interface XPT2046Options {
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly miso: Pin<number, "spi_miso">;
  readonly cs: Pin<number, "gpio">;
  /** Keeps reads off the bus while nothing touches the panel. */
  readonly irq?: Pin<number, "gpio">;
  /** 2 MHz by default; the chip takes up to 2.5 MHz. */
  readonly frequency?: Frequency;
  /** Least pressure of a touch; 400 by default. */
  readonly pressureThreshold?: u16;
}

/** The position is 0 without a touch. */
export interface Xpt2046Reading {
  readonly touched: bool;
  /** 12 bits, not calibrated to the display. */
  readonly rawX: u16;
  readonly rawY: u16;
  /** 0 to 8190. */
  readonly pressure: u16;
}

const RELEASED: Xpt2046Reading = { touched: false, rawX: 0, rawY: 0, pressure: 0 };

function median(samples: readonly number[]): u16 {
  return samples.toSorted((a, b) => a - b)[samples.length >> 1] ?? 0;
}

function decode(samples: readonly number[], threshold: u16): Xpt2046Reading {
  const [z1 = 0, z2 = 0] = samples;
  const pressure = z1 + FULL_SCALE - z2;
  return pressure < threshold
    ? { ...RELEASED, pressure }
    : {
        touched: true,
        rawX: median(samples.slice(2, 5)),
        rawY: median(samples.slice(5, 8)),
        pressure,
      };
}

export class XPT2046 implements HalDevice {
  readonly #bus: SpiBusRef;
  readonly #config: SpiConfig;
  readonly #irq: Pin<number, "gpio"> | undefined;
  readonly #threshold: u16;
  readonly #queue = new DeviceQueue<SpiError>("timeout");
  /** Off after a read that failed halfway, which looks like no touch. */
  #isIrqEnabled = false;

  constructor(bus: SpiBusRef, options: XPT2046Options) {
    const {
      sck,
      mosi,
      miso,
      cs,
      irq,
      frequency = hz(2_000_000),
      pressureThreshold = 400,
    } = options;
    this.#bus = bus;
    this.#config = {
      sck,
      mosi,
      miso,
      cs: createPin(cs.id, cs.name, ["spi_cs"]),
      frequency,
      mode: 0,
    };
    this.#irq = irq;
    this.#threshold = pressureThreshold;
  }

  attachHal(hal: Hal): void {
    this.#isIrqEnabled = false;
    this.#queue.attach(hal);
    hal.spi.configure(this.#bus, this.#config);
    if (this.#irq !== undefined) {
      hal.gpio.configure(this.#irq, "input", "up");
    }
  }

  detachHal(): void {
    this.#queue.detach();
  }

  async read(): Promise<Result<Xpt2046Reading, SpiError>> {
    return this.#queue.run(async (session) => {
      if (this.#isReleased(session.hal)) {
        return ok(RELEASED);
      }
      this.#isIrqEnabled = false;
      const samples = await this.#convertAll(session);
      if (!samples.ok) {
        return samples;
      }
      if (session.attached) {
        this.#isIrqEnabled = true;
      }
      return ok(decode(samples.value, this.#threshold));
    });
  }

  #isReleased({ gpio }: Hal): bool {
    return this.#irq !== undefined && this.#isIrqEnabled && gpio.read(this.#irq);
  }

  async #convertAll(session: DeviceSession): Promise<Result<readonly number[], SpiError>> {
    const samples: number[] = [];
    for (const command of COMMANDS) {
      const sample = await this.#convert(session, command);
      if (!sample.ok) {
        return sample;
      }
      samples.push(sample.value);
    }
    return ok(samples);
  }

  /** Other devices may have configured the bus since the last transfer. */
  async #convert({ hal, attached }: DeviceSession, command: u8): Promise<Result<u16, SpiError>> {
    if (!attached) {
      return err("timeout");
    }
    const received = new Uint8Array(3);
    hal.spi.configure(this.#bus, this.#config);
    const result = await hal.spi.transfer(this.#bus, Uint8Array.of(command, 0, 0), received);
    const [, high = 0, low = 0] = received;
    return result.ok ? ok((((high << 8) | low) >> 3) & 0x0f_ff) : result;
  }
}
