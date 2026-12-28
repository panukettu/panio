import type { VirtualI2cOptions } from "../types.ts";
import { I2cModel } from "./ds1307.ts";
import { type MagneticField, requireField } from "./mmc5603.ts";
import { requireFinite } from "./registers.ts";

const START_MEASUREMENT = 0x3;
const READ_MEASUREMENT = 0x4;
const READ_REGISTER = 0x5;
const WRITE_REGISTER = 0x6;
const EXIT = 0x8;
const RESET = 0xf;

const MEASURING = 0x20;
const ERROR = 0x10;
const WAS_RESET = 0x04;

const STARTUP_US = 1500;
/** Between idle and the first conversion, and after the last one. */
const OVERHEAD_US = 232;
/** Gain 7 and hall plate spinning 0xC. */
const POWER_ON: readonly (readonly [number, number])[] = [[0x00, 0x00_7c]];
const FILTER_REGISTER = 0x02;

const TEMPERATURE = 0x1;
const X = 0x2;
const Y = 0x4;
const Z = 0x8;

const OPEN_BUS = 0xff;

export interface Mlx90393State extends MagneticField {
  readonly kind: "mlx90393";
  readonly tempC: number;
}

function word(value: number): readonly number[] {
  const bounded = Math.min(0x7f_ff, Math.max(-0x80_00, Math.round(value)));
  return [(bounded >> 8) & 0xff, bounded & 0xff];
}

function temperatureWord(tempC: number): readonly number[] {
  const raw = Math.min(0xff_ff, Math.max(0, Math.round((tempC - 25) * 45.2 + 46_244)));
  return [raw >> 8, raw & 0xff];
}

/**
 * Models single measurements at gain 7, HALLCONF C, resolution 0 and no temperature compensation.
 * Every command except reset returns a status byte.
 */
export class VirtualMLX90393 extends I2cModel<Mlx90393State> {
  readonly kind = "mlx90393";
  #registers = new Map(POWER_ON);
  #field: MagneticField = { xUt: 0, yUt: 0, zUt: 0 };
  #tempC = 25;
  #reply: readonly number[] = [];
  #isStarting = false;
  #wasReset = true;
  #isMeasuring = false;
  #generation = 0;
  /** Of the last measurement, by axis bit. */
  #results: ReadonlyMap<number, readonly number[]> = new Map();

  constructor({ address = 0x0c }: VirtualI2cOptions = {}) {
    super(address);
  }

  /** Leaves the temperature as it is unless it gets one. */
  setField(xUt: number, yUt: number, zUt: number, tempC = this.#tempC): void {
    this.#field = requireField(xUt, yUt, zUt);
    this.#tempC = requireFinite("tempC", tempC);
    this.report();
  }

  write(data: Uint8Array): void {
    if (this.#isStarting) {
      return;
    }
    const [command = 0] = data;
    const reply = this.#execute(command >> 4, command & 0x0f, data.subarray(1));
    const [status = 0, ...values] = reply;
    const mode = this.#isMeasuring ? MEASURING : 0;
    const flags = status | mode | (this.#wasReset ? WAS_RESET : 0);
    this.#wasReset = command >> 4 === RESET;
    this.#reply = this.#wasReset ? [] : [flags, ...values];
  }

  read(into: Uint8Array): void {
    into.fill(OPEN_BUS);
    into.set(this.#reply.slice(0, into.length));
  }

  state(): Mlx90393State {
    return { kind: this.kind, ...this.#field, tempC: this.#tempC };
  }

  /** Returns the status and what follows it. */
  #execute(command: number, axes: number, data: Uint8Array): readonly number[] {
    switch (command) {
      case START_MEASUREMENT: {
        return [this.#start(axes) ? 0 : ERROR];
      }
      case READ_MEASUREMENT: {
        return this.#fetch(axes);
      }
      case READ_REGISTER: {
        return this.#readRegister(data);
      }
      case WRITE_REGISTER: {
        return this.#writeRegister(data);
      }
      default: {
        return [this.#leaveMode(command) ? 0 : ERROR];
      }
    }
  }

  #readRegister([register = 0]: Uint8Array): readonly number[] {
    const value = this.#registers.get(register >> 2) ?? 0;
    return [0, value >> 8, value & 0xff];
  }

  #writeRegister([high = 0, low = 0, register = 0]: Uint8Array): readonly number[] {
    this.#registers.set(register >> 2, (high << 8) | low);
    return [0];
  }

  #leaveMode(command: number): boolean {
    this.#generation += 1;
    this.#isMeasuring = false;
    if (command === RESET) {
      this.#registers = new Map(POWER_ON);
      this.#results = new Map();
      this.#isStarting = this.host !== undefined;
      this.host?.schedule(STARTUP_US, () => {
        this.#isStarting = false;
      });
    }
    return command === RESET || command === EXIT;
  }

  /** The conversions fail with the shortest filters, among them those of the power-up. */
  #start(axes: number): boolean {
    const config = this.#registers.get(FILTER_REGISTER) ?? 0;
    const oversampling = config & 0x03;
    const filter = (config >> 2) & 0x07;
    if (this.#isMeasuring || oversampling + filter < 2) {
      return false;
    }
    const axisUs = 67 + 64 * 2 ** oversampling * (2 + 2 ** filter);
    const temperatureUs = 67 + 192;
    this.#isMeasuring = true;
    this.#results = new Map();
    const generation = this.#generation;
    this.host?.schedule(3 * axisUs + temperatureUs + OVERHEAD_US, () =>
      this.#finish(axes, generation),
    );
    return true;
  }

  #finish(axes: number, generation: number): void {
    if (generation !== this.#generation) {
      return;
    }
    const { xUt, yUt, zUt } = this.#field;
    const results: (readonly [number, readonly number[]])[] = [
      [TEMPERATURE, temperatureWord(this.#tempC)],
      [X, word(xUt / 0.15)],
      [Y, word(yUt / 0.15)],
      [Z, word(zUt / 0.242)],
    ];
    this.#isMeasuring = false;
    this.#results = new Map(results.filter(([axis]) => (axes & axis) !== 0));
  }

  /** The low status bits count the words after the first one. */
  #fetch(axes: number): readonly number[] {
    const selected = [TEMPERATURE, X, Y, Z].filter((axis) => (axes & axis) !== 0);
    const words = selected.map((axis) => this.#results.get(axis));
    this.#results = new Map();
    return words.includes(undefined) || words.length === 0
      ? [ERROR]
      : [words.length - 1, ...words.flatMap((bytes) => bytes ?? [])];
  }
}
