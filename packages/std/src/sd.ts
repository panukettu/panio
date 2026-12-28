import {
  type Frequency,
  type Hal,
  type Pin,
  type Result,
  type SdConfig,
  type SdError,
  type SdHal,
  type SdMmcConfig,
  type SdSpiConfig,
  type SdStat,
  type SpiBusRef,
  type bool,
  type u32,
  type u8,
  asU32,
  createPin,
  err,
  hz,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue } from "./bus.ts";
import type { HalDevice } from "./types.ts";

export type { SdError, SdStat } from "@0xp/panio/hal";

export interface SdSpiOptions {
  readonly sck: Pin<number, "spi_sck">;
  readonly mosi: Pin<number, "spi_mosi">;
  readonly miso: Pin<number, "spi_miso">;
  readonly cs: Pin<number, "gpio">;
  /** 12 MHz by default, 20 MHz at most on ESP32 and 25 MHz on RP2. */
  readonly frequency?: Frequency;
}

/** The SDMMC peripheral of ESP32 and ESP32-S3 with one data line. ESP32 has it on pins 15, 14, 2. */
export interface SdMmcOptions {
  readonly cmd: Pin<number, "gpio">;
  readonly clk: Pin<number, "gpio">;
  readonly d0: Pin<number, "gpio">;
  /** 20 MHz by default, 40 MHz at most. */
  readonly frequency?: Frequency;
}

type SdCardArguments =
  | readonly [options: SdMmcOptions]
  | readonly [bus: SpiBusRef, options: SdSpiOptions];

/** Text is written as UTF-8. */
export type SdData = string | readonly u8[] | Uint8Array;

/** The HAL drives `cs` as a plain output, which any GPIO can be. */
function spiConfig(bus: SpiBusRef, options: SdSpiOptions): SdSpiConfig {
  const { sck, mosi, miso, cs, frequency = hz(12_000_000) } = options;
  return {
    sdmmc: false,
    bus,
    sck,
    mosi,
    miso,
    cs: createPin(cs.id, cs.name, ["spi_cs"]),
    freqHz: asU32(frequency.hz),
  };
}

function mmcConfig({ cmd, clk, d0, frequency = hz(20_000_000) }: SdMmcOptions): SdMmcConfig {
  return { sdmmc: true, bus: 0, cmd, clk, d0, freqHz: asU32(frequency.hz) };
}

function encode(data: SdData): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : Uint8Array.from(data);
}

/**
 * A FAT16 or FAT32 card, over SPI or one-bit SDMMC. Paths start at the root of the card, ignore case
 * and hold no `.` or `..`. Reads and writes open and close the file, so nothing is left unsaved.
 */
export class SdCard implements HalDevice {
  readonly #config: SdConfig;
  readonly #queue = new DeviceQueue<SdError>("not_mounted");
  #hal: SdHal | undefined;

  constructor(...args: SdCardArguments) {
    this.#config = args.length === 1 ? mmcConfig(args[0]) : spiConfig(args[0], args[1]);
  }

  attachHal(hal: Hal): void {
    this.detachHal();
    this.#queue.attach(hal);
    this.#hal = hal.sd;
  }

  detachHal(): void {
    this.unmount();
    this.#queue.detach();
    this.#hal = undefined;
  }

  /** Starts over with the card that is inserted now. Boards without SD support answer `invalid`. */
  async mount(): Promise<Result<void, SdError>> {
    return this.#run(async (sd) => sd.mount(this.#config));
  }

  unmount(): void {
    this.#hal?.unmount();
  }

  /** Stays true when the card is pulled out; operations then fail with `no_card`. */
  isMounted(): bool {
    return this.#hal?.isMounted() ?? false;
  }

  /** Fills `into` from `offset` and returns the number of bytes, which is 0 at the end. */
  async read(
    path: string,
    into: u8[] | Uint8Array,
    offset: u32 = 0,
  ): Promise<Result<u32, SdError>> {
    const bytes = new Uint8Array(into.length);
    const result = await this.#run(async (sd) => sd.read(path, asU32(offset), bytes));
    if (result.ok) {
      for (const [index, byte] of bytes.subarray(0, result.value).entries()) {
        into[index] = byte;
      }
    }
    return result;
  }

  /** Fails with `buffer_overflow` when the file is longer than `maxBytes`. */
  async readText(path: string, maxBytes = 512): Promise<Result<string, SdError>> {
    const bytes = new Uint8Array(maxBytes + 1);
    const result = await this.#run(async (sd) => sd.read(path, 0, bytes));
    if (!result.ok) {
      return result;
    }
    if (result.value > maxBytes) {
      return err("buffer_overflow");
    }
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    return ok(decoder.decode(bytes.subarray(0, result.value)));
  }

  /** Replaces the file. After `no_space` it holds the bytes that fit. */
  async write(path: string, data: SdData): Promise<Result<void, SdError>> {
    const bytes = encode(data);
    return this.#run(async (sd) => sd.write(path, bytes, false));
  }

  /** Creates the file when it is missing. */
  async append(path: string, data: SdData): Promise<Result<void, SdError>> {
    const bytes = encode(data);
    return this.#run(async (sd) => sd.write(path, bytes, true));
  }

  /** Removes a file or an empty directory. */
  async remove(path: string): Promise<Result<void, SdError>> {
    return this.#run(async (sd) => sd.remove(path));
  }

  async stat(path: string): Promise<Result<SdStat, SdError>> {
    return this.#run(async (sd) => sd.stat(path));
  }

  /** The parent directory must exist. */
  async mkdir(path: string): Promise<Result<void, SdError>> {
    return this.#run(async (sd) => sd.mkdir(path));
  }

  async #run<T>(operate: (sd: SdHal) => Promise<Result<T, SdError>>): Promise<Result<T, SdError>> {
    return this.#queue.run(async ({ hal }) =>
      hal.sd === undefined ? err("invalid") : operate(hal.sd),
    );
  }
}
