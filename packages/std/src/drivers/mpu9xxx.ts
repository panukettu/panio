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

interface RegisterValue {
  /** For another chip than the sensor itself. */
  readonly address?: u8;
  readonly register: u8;
  readonly value: u8;
}

/** `expect` compares a register that identifies the chip. */
export type RegisterStep =
  | ({ readonly kind: "expect" | "write" } & RegisterValue)
  | { readonly kind: "wait"; readonly ms: number };

export interface RegisterRead {
  readonly address?: u8;
  /** What to do before the read. */
  readonly steps?: readonly RegisterStep[];
  readonly register: u8;
  readonly length: number;
}

export type SensorInitError = I2cError | "wrong_chip_id";
export type SensorReadError = SensorInitError | "not_initialized";

/** What the chips with byte registers share. Not part of the app API. */
export abstract class RegisterSensor implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #queue = new DeviceQueue<I2cError>("bus_error");
  #ready = false;

  constructor(bus: I2cBusRef, options: I2cDeviceOptions, defaultAddress: u8) {
    const { sda, scl, address = defaultAddress, frequency = hz(400_000) } = options;
    this.#bus = bus;
    this.#address = address;
    this.#config = { sda, scl, frequency };
  }

  attachHal(hal: Hal): void {
    this.#ready = false;
    this.#queue.attach(hal);
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#ready = false;
    this.#queue.detach();
  }

  /** The sensor can be read once all steps have succeeded. */
  protected async setUp(steps: readonly RegisterStep[]): Promise<Result<void, SensorInitError>> {
    const begun = await this.begin(steps);
    return begun.ok ? ok(undefined) : begun;
  }

  /** Like `setUp`, for a sensor that also has data to load. */
  protected async begin(
    steps: readonly RegisterStep[],
    ...reads: RegisterRead[]
  ): Promise<Result<Uint8Array, SensorInitError>> {
    this.#ready = false;
    return this.#queue.run(async (session) => {
      const prepared = await this.#runSteps(session, steps);
      const loaded = prepared.ok ? await this.#collect(session, reads) : prepared;
      this.#ready = loaded.ok && session.attached;
      return loaded;
    });
  }

  /** The bytes of all reads in a row. Other operations of the sensor wait until the last one. */
  protected async sample(...reads: RegisterRead[]): Promise<Result<Uint8Array, SensorReadError>> {
    if (!this.#ready) {
      return err("not_initialized");
    }
    return this.#queue.run(async (session) => this.#collect(session, reads));
  }

  async #collect(
    session: DeviceSession,
    reads: readonly RegisterRead[],
  ): Promise<Result<Uint8Array, SensorInitError>> {
    const bytes: number[] = [];
    for (const read of reads) {
      if (!session.attached) {
        return err("bus_error");
      }
      const part = await this.#read(session, read);
      if (!part.ok) {
        return part;
      }
      bytes.push(...part.value);
    }
    return ok(Uint8Array.from(bytes));
  }

  async #read(
    session: DeviceSession,
    { address = this.#address, steps = [], register, length }: RegisterRead,
  ): Promise<Result<Uint8Array, SensorInitError>> {
    const prepared = await this.#runSteps(session, steps);
    if (!prepared.ok) {
      return prepared;
    }
    const into = new Uint8Array(length);
    const { i2c } = session.hal;
    const result = await i2c.writeRead(this.#bus, address, Uint8Array.of(register), into);
    return result.ok ? ok(into) : result;
  }

  async #runSteps(
    session: DeviceSession,
    steps: readonly RegisterStep[],
  ): Promise<Result<void, SensorInitError>> {
    for (const step of steps) {
      const done = await this.#runStep(session, step);
      if (!done.ok) {
        return done;
      }
      if (!session.attached) {
        return err("bus_error");
      }
    }
    return ok(undefined);
  }

  async #runStep(
    session: DeviceSession,
    step: RegisterStep,
  ): Promise<Result<void, SensorInitError>> {
    const { i2c, clock } = session.hal;
    if (step.kind === "wait") {
      await clock.sleep(ms(step.ms));
      return ok(undefined);
    }
    const { address = this.#address, register, value } = step;
    if (step.kind === "write") {
      return i2c.write(this.#bus, address, Uint8Array.of(register, value));
    }
    const id = await this.#read(session, { address, register, length: 1 });
    if (!id.ok) {
      return id;
    }
    return id.value[0] === value ? ok(undefined) : err("wrong_chip_id");
  }
}

export function int16(bytes: Uint8Array, offset: number, littleEndian = false): number {
  return new DataView(bytes.buffer, bytes.byteOffset).getInt16(offset, littleEndian);
}

export type MPU9xxxOptions = I2cDeviceOptions;

/** In g, degrees per second and degrees Celsius. */
export interface Mpu6AxisReading {
  readonly ax: f32;
  readonly ay: f32;
  readonly az: f32;
  readonly gx: f32;
  readonly gy: f32;
  readonly gz: f32;
  readonly tempC: f32;
}

/** The magnetometer has its own axes: its x is the y of the others, and its z points down. */
export interface Mpu9AxisReading extends Mpu6AxisReading {
  /** In µT. */
  readonly mx: f32;
  readonly my: f32;
  readonly mz: f32;
}

interface MotionChip {
  readonly whoAmI: u8;
  readonly celsiusDivisor: number;
  readonly celsiusOffset: number;
}

const ACCEL_LSB_PER_G = 16_384;
const GYRO_LSB_PER_DPS = 131;
const MOTION: RegisterRead = { register: 0x3b, length: 14 };

const AK8963_ADDRESS = 0x0c;
const MICROTESLA_PER_LSB = 0.15;
/** Up to ST2: the magnetometer holds its data until that is read. */
const FIELD: RegisterRead = { address: AK8963_ADDRESS, register: 0x03, length: 7 };

function wakeSteps(whoAmI: u8): readonly RegisterStep[] {
  return [
    { kind: "expect", register: 0x75, value: whoAmI },
    { kind: "write", register: 0x6b, value: 0x01 }, // clock from the gyro's PLL
    { kind: "wait", ms: 50 },
    { kind: "write", register: 0x1b, value: 0x00 }, // 250 degrees per second
    { kind: "write", register: 0x1c, value: 0x00 }, // 2 g
  ];
}

const WAKE_AK8963: readonly RegisterStep[] = [
  { kind: "write", register: 0x37, value: 0x02 }, // BYPASS_EN puts it on the bus
  { kind: "expect", address: AK8963_ADDRESS, register: 0x00, value: 0x48 },
  { kind: "write", address: AK8963_ADDRESS, register: 0x0a, value: 0x16 }, // 16 bits, 100 Hz
  { kind: "wait", ms: 10 },
];

function decodeMotion(
  bytes: Uint8Array,
  { celsiusDivisor, celsiusOffset }: MotionChip,
): Mpu6AxisReading {
  return {
    ax: int16(bytes, 0) / ACCEL_LSB_PER_G,
    ay: int16(bytes, 2) / ACCEL_LSB_PER_G,
    az: int16(bytes, 4) / ACCEL_LSB_PER_G,
    tempC: int16(bytes, 6) / celsiusDivisor + celsiusOffset,
    gx: int16(bytes, 8) / GYRO_LSB_PER_DPS,
    gy: int16(bytes, 10) / GYRO_LSB_PER_DPS,
    gz: int16(bytes, 12) / GYRO_LSB_PER_DPS,
  };
}

abstract class Mpu6Axis extends RegisterSensor {
  protected abstract readonly chip: MotionChip;

  constructor(bus: I2cBusRef, options: MPU9xxxOptions) {
    super(bus, options, 0x68);
  }

  async init(): Promise<Result<void, SensorInitError>> {
    return this.setUp(wakeSteps(this.chip.whoAmI));
  }

  async read(): Promise<Result<Mpu6AxisReading, SensorReadError>> {
    const bytes = await this.sample(MOTION);
    return bytes.ok ? ok(decodeMotion(bytes.value, this.chip)) : bytes;
  }
}

abstract class Mpu9Axis extends RegisterSensor {
  protected abstract readonly chip: MotionChip;

  constructor(bus: I2cBusRef, options: MPU9xxxOptions) {
    super(bus, options, 0x68);
  }

  async init(): Promise<Result<void, SensorInitError>> {
    return this.setUp([...wakeSteps(this.chip.whoAmI), ...WAKE_AK8963]);
  }

  async read(): Promise<Result<Mpu9AxisReading, SensorReadError>> {
    const sampled = await this.sample(MOTION, FIELD);
    if (!sampled.ok) {
      return sampled;
    }
    const field = sampled.value.subarray(MOTION.length);
    return ok({
      ...decodeMotion(sampled.value, this.chip),
      mx: int16(field, 0, true) * MICROTESLA_PER_LSB,
      my: int16(field, 2, true) * MICROTESLA_PER_LSB,
      mz: int16(field, 4, true) * MICROTESLA_PER_LSB,
    });
  }
}

export class MPU6500 extends Mpu6Axis {
  protected readonly chip = { whoAmI: 0x70, celsiusDivisor: 333.87, celsiusOffset: 21 };
}

/** The IMU of the M5StickC Plus2. */
export class MPU6886 extends Mpu6Axis {
  protected readonly chip = { whoAmI: 0x19, celsiusDivisor: 326.8, celsiusOffset: 25 };
}

export class MPU9250 extends Mpu9Axis {
  protected readonly chip = { whoAmI: 0x71, celsiusDivisor: 333.87, celsiusOffset: 21 };
}

export class MPU9255 extends Mpu9Axis {
  protected readonly chip = { whoAmI: 0x73, celsiusDivisor: 333.87, celsiusOffset: 21 };
}
