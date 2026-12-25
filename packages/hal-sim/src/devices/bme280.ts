import type { DeviceHost, EnvironmentReading, VirtualI2cDevice } from "../types.ts";

const CHIP_ID = 0x60;
const ROOM: EnvironmentReading = { temperatureC: 25, pressurePa: 101_325, humidityPct: 50 };

/**
 * Trimming words of a chip without second-order terms, so that every reading has an exact raw
 * value. The words that are not listed are zero.
 */
const T1 = 27_504;
const T2 = 26_435;
const P1 = 32_768;
const H2 = 128;

const CTRL_HUM = 0xf2;
const CTRL_MEAS = 0xf4;
const CONFIG = 0xf5;
const WRITABLE: ReadonlySet<number> = new Set([CTRL_HUM, CTRL_MEAS, CONFIG]);
const MODE_MASK = 0x03;
const SAMPLES = 0xf7;
/** Raw values of a chip that has not measured yet. */
const NO_SAMPLES = Uint8Array.of(0x80, 0, 0, 0x80, 0, 0, 0x80, 0);

export interface VirtualBME280Options {
  readonly address?: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function powerOnRegisters(): Uint8Array {
  const registers = new Uint8Array(256);
  const view = new DataView(registers.buffer);
  view.setUint16(0x88, T1, true);
  view.setInt16(0x8a, T2, true);
  view.setUint16(0x8e, P1, true);
  view.setInt16(0xe1, H2, true);
  registers[0xd0] = CHIP_ID;
  registers.set(NO_SAMPLES, SAMPLES);
  return registers;
}

/** Inverse of the datasheet's compensation formulas for the trimming words above. */
function encodeSamples({ temperatureC, pressurePa, humidityPct }: EnvironmentReading): Uint8Array {
  const temperature = Math.round(((temperatureC * 5120) / T2 + T1 / 1024) * 16_384);
  const pressure = Math.round(1_048_576 - (pressurePa * P1) / 6250);
  const humidity = Math.round((humidityPct * 65_536) / H2);
  const samples = new Uint8Array(8);
  const view = new DataView(samples.buffer);
  view.setUint32(0, pressure << 12);
  view.setUint32(3, temperature << 12);
  view.setUint16(6, humidity);
  return samples;
}

export class VirtualBME280 implements VirtualI2cDevice {
  readonly kind = "bme280";
  readonly address: number;
  readonly #registers = powerOnRegisters();
  #host: DeviceHost | undefined;
  #pointer = 0;
  #reading = ROOM;

  constructor({ address = 0x76 }: VirtualBME280Options = {}) {
    this.address = address;
  }

  connect(host: DeviceHost): void {
    this.#host = host;
    host.showReading(this.#reading);
  }

  /** Values outside the measuring range of the chip are clamped to it. */
  setReading({ temperatureC, pressurePa, humidityPct }: EnvironmentReading): void {
    this.#reading = {
      temperatureC: clamp(temperatureC, -40, 85),
      pressurePa: clamp(pressurePa, 30_000, 110_000),
      humidityPct: clamp(humidityPct, 0, 100),
    };
    this.#measure();
    this.#host?.showReading(this.#reading);
  }

  reading(): EnvironmentReading {
    return this.#reading;
  }

  /** One byte selects a register; more are register/value pairs. */
  write(data: Uint8Array): void {
    const [first = 0] = data;
    this.#pointer = first;
    for (let index = 0; index + 1 < data.length; index += 2) {
      const [register = 0, value = 0] = data.subarray(index, index + 2);
      if (WRITABLE.has(register)) {
        this.#registers[register] = value;
      }
    }
    this.#measure();
  }

  read(into: Uint8Array): void {
    into.set(this.#registers.subarray(this.#pointer, this.#pointer + into.length));
    this.#pointer += into.length;
  }

  #measure(): void {
    const isAsleep = ((this.#registers[CTRL_MEAS] ?? 0) & MODE_MASK) === 0;
    if (!isAsleep) {
      this.#registers.set(encodeSamples(this.#reading), SAMPLES);
    }
  }
}
