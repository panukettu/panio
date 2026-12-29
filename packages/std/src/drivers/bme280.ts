import {
  Bytes,
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type u8,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import type {
  BME280Options,
  Bme280Calibration,
  Bme280Error,
  Bme280Reading,
  HalDevice,
} from "../types.ts";
import { compensate, parseCalibration, parseSamples } from "./bme280-compensation.ts";

export type { BME280Options, Bme280Error, Bme280Reading } from "../types.ts";

const CHIP_ID = 0x60;
const FIRST_CONVERSION_MS = 10;

/** Register/value pairs. The chip ignores `config` writes unless it is asleep. */
const START_SAMPLING = Uint8Array.of(
  0xf4, // ctrl_meas: sleep
  0x00,
  0xf2, // ctrl_hum: humidity x1, latched by the next ctrl_meas write
  0x01,
  0xf5, // config: 125 ms standby, filter off
  0x40,
  0xf4, // ctrl_meas: temperature x1, pressure x1, normal mode
  0x27,
);

export class BME280 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #samples = new Bytes(8);
  #hal: Hal | undefined;
  #calibration: Bme280Calibration | undefined;

  constructor(bus: I2cBusRef, options: BME280Options) {
    const { sda, scl, address = 0x76, frequency = hz(400_000) } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
  }

  attachHal(hal: Hal): void {
    this.#hal = hal;
    this.#calibration = undefined;
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#hal = undefined;
    this.#calibration = undefined;
  }

  async init(): Promise<Result<void, Bme280Error>> {
    const hal = this.#hal;
    const identified = await this.#identify();
    if (!identified.ok) {
      return identified;
    }
    const calibration = await this.#readCalibration();
    return calibration.ok ? this.#finishInit(hal, calibration.value) : calibration;
  }

  async #finishInit(
    hal: Hal | undefined,
    calibration: Bme280Calibration,
  ): Promise<Result<void, Bme280Error>> {
    const started = await this.#startSampling();
    if (!started.ok) {
      return started;
    }
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    this.#calibration = calibration;
    return started;
  }

  async read(): Promise<Result<Bme280Reading, Bme280Error>> {
    if (this.#calibration === undefined) {
      return err("not_initialized");
    }
    const sampled = await this.#readRegisters(0xf7, this.#samples);
    return sampled.ok ? ok(compensate(this.#calibration, parseSamples(this.#samples))) : sampled;
  }

  async #identify(): Promise<Result<void, Bme280Error>> {
    const chipId = new Bytes(1);
    const answered = await this.#readRegisters(0xd0, chipId);
    return answered.ok && chipId.get(0) !== CHIP_ID ? err("wrong_chip_id") : answered;
  }

  async #readCalibration(): Promise<Result<Bme280Calibration, I2cError>> {
    const main = new Bytes(26);
    const humidity = new Bytes(7);
    const mainRead = await this.#readRegisters(0x88, main);
    if (!mainRead.ok) {
      return mainRead;
    }
    const humidityRead = await this.#readRegisters(0xe1, humidity);
    return humidityRead.ok ? ok(parseCalibration(main, humidity)) : humidityRead;
  }

  async #startSampling(): Promise<Result<void, I2cError>> {
    if (this.#hal === undefined) {
      return err("bus_error");
    }
    const { i2c, clock } = this.#hal;
    const configured = await i2c.write(this.#bus, this.#address, START_SAMPLING);
    if (configured.ok) {
      await clock.sleep(ms(FIRST_CONVERSION_MS));
    }
    return configured;
  }

  async #readRegisters(first: u8, into: Bytes<number>): Promise<Result<void, I2cError>> {
    if (this.#hal === undefined) {
      return err("bus_error");
    }
    const { i2c } = this.#hal;
    return i2c.writeRead(this.#bus, this.#address, Uint8Array.of(first), into.raw());
  }
}
