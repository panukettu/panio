import {
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type f32,
  type u8,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue, type DeviceSession } from "../bus.ts";
import type { HalDevice, I2cDeviceOptions } from "../types.ts";

const FIELD = 0x00;
const STATUS = 0x18;
const MEASURED = 0x40;
const CONTROL = 0x1b;
const MEASURE = 0x01;
/** Magnetizes the sensor. */
const SET = 0x08;
const PRODUCT_ID = 0x39;
const MMC5603_ID = 0x10;

const MEASUREMENT_MS = 7;
const POLL_MS = 5;
const MAX_POLLS = 10;

const ZERO_FIELD = 0x8_00_00;
/** 0.0625 mG. */
const MICROTESLA_PER_COUNT = 6.25e-3;

export type MMC5603Options = I2cDeviceOptions;

export type Mmc5603Error = I2cError | "wrong_chip_id";

export interface Mmc5603Reading {
  readonly xUt: f32;
  readonly yUt: f32;
  readonly zUt: f32;
}

/** The low four bits of all axes follow the high ones. */
function field(data: Uint8Array, axis: number): f32 {
  const [high = 0, middle = 0] = data.subarray(2 * axis);
  const low = data[6 + axis] ?? 0;
  const raw = (high << 12) | (middle << 4) | (low >> 4);
  return (raw - ZERO_FIELD) * MICROTESLA_PER_COUNT;
}

export class MMC5603 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #queue = new DeviceQueue<I2cError>("bus_error");
  #prepared: DeviceSession | undefined;

  constructor(bus: I2cBusRef, options: MMC5603Options) {
    const { sda, scl, address = 0x30, frequency = hz(400_000) } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
  }

  attachHal(hal: Hal): void {
    this.#queue.attach(hal);
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#queue.detach();
  }

  /** Takes one measurement. The first read, or one after an error, also checks the chip. */
  async read(): Promise<Result<Mmc5603Reading, Mmc5603Error>> {
    return this.#queue.run(async (session) => {
      const isPrepared = this.#prepared === session;
      this.#prepared = undefined;
      const prepared = isPrepared ? ok(undefined) : await this.#prepare(session);
      const reading = prepared.ok ? await this.#measure(session) : prepared;
      if (reading.ok && session.attached) {
        this.#prepared = session;
      }
      return reading;
    });
  }

  async #prepare(session: DeviceSession): Promise<Result<void, Mmc5603Error>> {
    const id = await this.#read(session, PRODUCT_ID, 1);
    if (!id.ok) {
      return id;
    }
    if (id.value[0] !== MMC5603_ID) {
      return err("wrong_chip_id");
    }
    const set = await this.#control(session, SET);
    if (set.ok) {
      await session.hal.clock.sleep(ms(1));
    }
    return set;
  }

  async #measure(session: DeviceSession): Promise<Result<Mmc5603Reading, I2cError>> {
    const started = await this.#control(session, MEASURE);
    if (!started.ok) {
      return started;
    }
    await session.hal.clock.sleep(ms(MEASUREMENT_MS));
    const measured = await this.#waitUntilMeasured(session);
    const data = measured.ok ? await this.#read(session, FIELD, 9) : measured;
    if (!data.ok) {
      return data;
    }
    const { value } = data;
    return ok({ xUt: field(value, 0), yUt: field(value, 1), zUt: field(value, 2) });
  }

  async #waitUntilMeasured(session: DeviceSession): Promise<Result<void, I2cError>> {
    for (let polls = 0; polls <= MAX_POLLS; polls += 1) {
      if (polls > 0) {
        await session.hal.clock.sleep(ms(POLL_MS));
      }
      const status = await this.#read(session, STATUS, 1);
      if (!status.ok) {
        return status;
      }
      if (((status.value[0] ?? 0) & MEASURED) !== 0) {
        return ok(undefined);
      }
    }
    return err("timeout");
  }

  async #control({ hal, attached }: DeviceSession, bits: u8): Promise<Result<void, I2cError>> {
    return attached
      ? hal.i2c.write(this.#bus, this.#address, Uint8Array.of(CONTROL, bits))
      : err("bus_error");
  }

  async #read(
    { hal, attached }: DeviceSession,
    register: u8,
    length: number,
  ): Promise<Result<Uint8Array, I2cError>> {
    if (!attached) {
      return err("bus_error");
    }
    const data = new Uint8Array(length);
    const command = Uint8Array.of(register);
    const result = await hal.i2c.writeRead(this.#bus, this.#address, command, data);
    return result.ok ? ok(data) : result;
  }
}
