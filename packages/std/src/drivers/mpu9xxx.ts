import {
  type Hal,
  type I2cBusRef,
  type I2cConfig,
  type I2cError,
  type Result,
  type bool,
  type f32,
  type u8,
  err,
  hz,
  ms,
  ok,
} from "@0xp/panio/hal";

import { DeviceQueue, type DeviceSession } from "../bus.ts";
import type { HalDevice, I2cDeviceOptions } from "../types.ts";

interface RegisterRef {
  /** For another chip than the sensor itself. */
  readonly address?: u8;
  readonly register: u8;
}

/** `expect` compares a register that identifies the chip. */
interface ExpectStep extends RegisterRef {
  readonly kind: "expect";
  readonly values: readonly u8[];
}

interface WriteStep extends RegisterRef {
  readonly kind: "write";
  readonly value: u8;
}

interface ReadStep extends RegisterRef {
  readonly kind: "read";
  readonly length: number;
}

/** Reads a register once per millisecond until it has the bit. */
interface UntilStep extends RegisterRef {
  readonly kind: "until";
  readonly bit: u8;
}

interface WaitStep {
  readonly kind: "wait";
  readonly ms: number;
}

/** The steps of an operation run in a row. Its result are the bytes of all `read` steps. */
export type RegisterStep = ExpectStep | WriteStep | ReadStep | UntilStep | WaitStep;

/** The chip answers `sensor_error` when its calibration or a measurement is invalid. */
export type SensorInitError = I2cError | "wrong_chip_id" | "sensor_error";
export type SensorReadError = SensorInitError | "not_initialized";

const NO_BYTES = new Uint8Array();
const MAX_POLLS = 20;

function requireAddress(address: number): void {
  if (!Number.isInteger(address) || address < 0 || address > 0x7f) {
    throw new RangeError(`an I2C address must be an integer from 0 to 127, not ${address}`);
  }
}

/** What the chips with byte registers share. Not part of the app API. */
export abstract class RegisterSensor implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #queue = new DeviceQueue<I2cError>("bus_error");
  #ready = false;

  constructor(bus: I2cBusRef, options: I2cDeviceOptions, defaultAddress: u8) {
    const { sda, scl, address = defaultAddress, frequency = hz(400_000) } = options;
    requireAddress(address);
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

  /**
   * The sensor can be read once all steps have succeeded and `load` has accepted their bytes. An
   * attachment that has ended in the meantime changes nothing.
   */
  protected async setUp(
    steps: readonly RegisterStep[],
    load: (bytes: Uint8Array) => bool = () => true,
  ): Promise<Result<void, SensorInitError>> {
    return this.#queue.run(async (session) => {
      this.#ready = false;
      const loaded = await this.#runSteps(session, steps);
      if (!loaded.ok || !session.attached) {
        return loaded.ok ? err("bus_error") : loaded;
      }
      this.#ready = load(loaded.value);
      return this.#ready ? ok(undefined) : err("sensor_error");
    });
  }

  /** Waits for an `init` or `read` that is under way. */
  protected async sample<T>(
    steps: readonly RegisterStep[],
    decode: (bytes: Uint8Array) => Result<T, SensorReadError>,
  ): Promise<Result<T, SensorReadError>> {
    return this.#queue.run(async (session) => {
      if (!this.#ready) {
        return err("not_initialized");
      }
      const sampled = await this.#runSteps(session, steps);
      return sampled.ok ? decode(sampled.value) : sampled;
    });
  }

  async #runSteps(
    session: DeviceSession,
    steps: readonly RegisterStep[],
  ): Promise<Result<Uint8Array, SensorInitError>> {
    const bytes: number[] = [];
    for (const step of steps) {
      if (!session.attached) {
        return err("bus_error");
      }
      const done = await this.#runStep(session, step);
      if (!done.ok) {
        return done;
      }
      bytes.push(...done.value);
    }
    return ok(Uint8Array.from(bytes));
  }

  async #runStep(
    session: DeviceSession,
    step: RegisterStep,
  ): Promise<Result<Uint8Array, SensorInitError>> {
    switch (step.kind) {
      case "wait": {
        await session.hal.clock.sleep(ms(step.ms));
        return ok(NO_BYTES);
      }
      case "read": {
        return this.#read(session, step, step.length);
      }
      case "write": {
        return this.#write(session, step);
      }
      case "until": {
        return this.#poll(session, step);
      }
      default: {
        return this.#identify(session, step);
      }
    }
  }

  async #identify(
    session: DeviceSession,
    step: ExpectStep,
  ): Promise<Result<Uint8Array, SensorInitError>> {
    const id = await this.#read(session, step, 1);
    if (!id.ok) {
      return id;
    }
    return step.values.includes(id.value[0] ?? 0) ? ok(NO_BYTES) : err("wrong_chip_id");
  }

  async #read(
    { hal }: DeviceSession,
    { address = this.#address, register }: RegisterRef,
    length: number,
  ): Promise<Result<Uint8Array, I2cError>> {
    const into = new Uint8Array(length);
    const result = await hal.i2c.writeRead(this.#bus, address, Uint8Array.of(register), into);
    return result.ok ? ok(into) : result;
  }

  async #write(
    { hal }: DeviceSession,
    { address = this.#address, register, value }: WriteStep,
  ): Promise<Result<Uint8Array, I2cError>> {
    const written = await hal.i2c.write(this.#bus, address, Uint8Array.of(register, value));
    return written.ok ? ok(NO_BYTES) : written;
  }

  async #poll(session: DeviceSession, step: UntilStep): Promise<Result<Uint8Array, I2cError>> {
    for (let poll = 0; poll < MAX_POLLS && session.attached; poll += 1) {
      const status = await this.#read(session, step, 1);
      if (!status.ok || ((status.value[0] ?? 0) & step.bit) !== 0) {
        return status.ok ? ok(NO_BYTES) : status;
      }
      await session.hal.clock.sleep(ms(1));
    }
    return err("timeout");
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
const MOTION: RegisterStep = { kind: "read", register: 0x3b, length: 14 };

const AK8963_ADDRESS = 0x0c;
const MICROTESLA_PER_LSB = 0.15;
/** The data and ST2, which releases the magnetometer for its next sample. */
const FIELD_BYTES = 7;
const ST2 = 6;
const HOFL = 0x08;
/** A sample is read once: ST1 has DRDY as soon as there is another one, at most 10 ms later. */
const NINE_AXES: readonly RegisterStep[] = [
  { kind: "until", address: AK8963_ADDRESS, register: 0x02, bit: 0x01 },
  { kind: "read", address: AK8963_ADDRESS, register: 0x03, length: FIELD_BYTES },
  MOTION,
];

function wakeSteps(whoAmI: u8): readonly RegisterStep[] {
  return [
    { kind: "expect", register: 0x75, values: [whoAmI] },
    { kind: "write", register: 0x6b, value: 0x01 }, // clock from the gyro's PLL
    { kind: "wait", ms: 50 },
    { kind: "write", register: 0x1b, value: 0x00 }, // 250 degrees per second
    { kind: "write", register: 0x1c, value: 0x00 }, // 2 g
  ];
}

function ak8963Mode(value: u8): RegisterStep {
  return { kind: "write", address: AK8963_ADDRESS, register: 0x0a, value };
}

/** Modes change in power-down only, 100 us after it has been entered. */
const POWER_DOWN_AK8963: readonly RegisterStep[] = [ak8963Mode(0x00), { kind: "wait", ms: 2 }];

const WAKE_AK8963: readonly RegisterStep[] = [
  { kind: "write", register: 0x37, value: 0x02 }, // BYPASS_EN puts it on the bus
  { kind: "expect", address: AK8963_ADDRESS, register: 0x00, values: [0x48] },
  ...POWER_DOWN_AK8963,
  ak8963Mode(0x0f), // fuse ROM
  { kind: "read", address: AK8963_ADDRESS, register: 0x10, length: 3 }, // ASAX to ASAZ
  ...POWER_DOWN_AK8963,
  ak8963Mode(0x16), // 16 bits, 100 Hz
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
    return this.sample([MOTION], (bytes) => ok(decodeMotion(bytes, this.chip)));
  }
}

abstract class Mpu9Axis extends RegisterSensor {
  protected abstract readonly chip: MotionChip;
  /** ASAX to ASAZ: the factory's adjustment of the sensitivity. */
  #adjustment: Uint8Array = new Uint8Array(3);

  constructor(bus: I2cBusRef, options: MPU9xxxOptions) {
    super(bus, options, 0x68);
  }

  async init(): Promise<Result<void, SensorInitError>> {
    return this.setUp([...wakeSteps(this.chip.whoAmI), ...WAKE_AK8963], (bytes) => {
      this.#adjustment = bytes;
      return true;
    });
  }

  /** Fails with `sensor_error` in a field that is too strong for the magnetometer. */
  async read(): Promise<Result<Mpu9AxisReading, SensorReadError>> {
    return this.sample(NINE_AXES, (bytes) => {
      if (((bytes[ST2] ?? 0) & HOFL) !== 0) {
        return err("sensor_error");
      }
      const motion = decodeMotion(bytes.subarray(FIELD_BYTES), this.chip);
      const [mx, my, mz] = [this.#field(bytes, 0), this.#field(bytes, 1), this.#field(bytes, 2)];
      return ok({ ...motion, mx, my, mz });
    });
  }

  #field(bytes: Uint8Array, axis: number): f32 {
    const adjustment = 1 + ((this.#adjustment[axis] ?? 0) - 128) / 256;
    return int16(bytes, 2 * axis, true) * MICROTESLA_PER_LSB * adjustment;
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
