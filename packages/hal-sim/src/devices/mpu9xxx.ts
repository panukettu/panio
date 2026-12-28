import { asI16 } from "@0xp/panio/hal";

import type { DeviceHost, MotionReading, VirtualI2cDevice, VirtualI2cOptions } from "../types.ts";
import { requireFinite } from "./registers.ts";

function requireInteger(name: string, value: number, limit: number): number {
  if (!Number.isInteger(value) || value < 0 || value > limit) {
    throw new RangeError(`${name} must be an integer from 0 to ${limit}, not ${value}`);
  }
  return value;
}

/** Byte registers behind a pointer that moves on with every byte. */
export abstract class RegisterChip implements VirtualI2cDevice {
  abstract readonly kind: string;
  readonly address: number;
  protected readonly registers = new Uint8Array(256);
  protected readonly view = new DataView(this.registers.buffer);
  protected pointer = 0;

  constructor(address: number) {
    this.address = requireInteger("address", address, 0x7f);
  }

  write(data: Uint8Array): void {
    this.pointer = data[0] ?? 0;
    for (const byte of data.subarray(1)) {
      this.registers[this.pointer] = byte;
      this.pointer = (this.pointer + 1) & 0xff;
    }
  }

  read(into: Uint8Array): void {
    this.measure();
    for (let i = 0; i < into.length; i += 1) {
      into[i] = this.view.getUint8(this.pointer);
      this.pointer = (this.pointer + 1) & 0xff;
    }
  }

  /** Stores what the chip has measured by now in its registers. */
  protected abstract measure(): void;

  /** Values beyond the range of a word are cut to it. */
  protected storeWords(first: number, values: readonly number[], littleEndian = false): void {
    for (const [index, value] of values.entries()) {
      this.view.setInt16(first + 2 * index, asI16(Math.round(value)), littleEndian);
    }
  }
}

export interface Axes {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export function finiteAxes(x: number, y: number, z: number): Axes {
  return { x: requireFinite("x", x), y: requireFinite("y", y), z: requireFinite("z", z) };
}

const WHO_AM_I = 0x75;
const POWER = 0x6b;
const SLEEP = 0x40;
const BYPASS = 0x37;
const BYPASS_EN = 0x02;
const GYRO_LSB_PER_DPS = [131, 65.5, 32.8, 16.4];

interface MotionChip {
  readonly whoAmI: number;
  readonly celsiusDivisor: number;
  readonly celsiusOffset: number;
  /** PWR_MGMT_1 after power-up. */
  readonly power: number;
}

const MPU6500_CHIP: MotionChip = {
  whoAmI: 0x70,
  celsiusDivisor: 333.87,
  celsiusOffset: 21,
  power: 0x01,
};

/** Keeps its last sample while it sleeps. */
abstract class VirtualMotionChip extends RegisterChip {
  readonly #chip: MotionChip;
  #motion: MotionReading = {
    accelX: 0,
    accelY: 0,
    accelZ: 1,
    gyroX: 0,
    gyroY: 0,
    gyroZ: 0,
    temperatureC: 25,
  };

  constructor({ address = 0x68 }: VirtualI2cOptions, chip: MotionChip) {
    super(address);
    this.#chip = chip;
    this.registers[WHO_AM_I] = chip.whoAmI;
    this.registers[POWER] = chip.power;
  }

  /** In g. */
  setAccel(x: number, y: number, z: number): void {
    this.setReading({ accelX: x, accelY: y, accelZ: z });
  }

  /** In degrees per second. */
  setGyro(x: number, y: number, z: number): void {
    this.setReading({ gyroX: x, gyroY: y, gyroZ: z });
  }

  setTemperature(temperatureC: number): void {
    this.setReading({ temperatureC });
  }

  setReading(change: Partial<MotionReading>): void {
    for (const [name, value] of Object.entries(change)) {
      requireFinite(name, value);
    }
    this.#motion = { ...this.#motion, ...change };
  }

  snapshot() {
    return { kind: this.kind, ...this.#motion } as const;
  }

  protected measure(): void {
    if ((this.view.getUint8(POWER) & SLEEP) !== 0) {
      return;
    }
    const { accelX, accelY, accelZ, gyroX, gyroY, gyroZ, temperatureC } = this.#motion;
    const { celsiusDivisor, celsiusOffset } = this.#chip;
    const accel = 16_384 >> ((this.view.getUint8(0x1c) >> 3) & 3);
    const gyro = GYRO_LSB_PER_DPS[(this.view.getUint8(0x1b) >> 3) & 3] ?? 0;
    this.storeWords(0x3b, [accelX * accel, accelY * accel, accelZ * accel]);
    this.storeWords(0x41, [(temperatureC - celsiusOffset) * celsiusDivisor]);
    this.storeWords(0x43, [gyroX * gyro, gyroY * gyro, gyroZ * gyro]);
  }
}

export class VirtualMPU6500 extends VirtualMotionChip {
  readonly kind = "mpu6500";

  constructor(options: VirtualI2cOptions = {}) {
    super(options, MPU6500_CHIP);
  }
}

export class VirtualMPU6886 extends VirtualMotionChip {
  readonly kind = "mpu6886";

  constructor(options: VirtualI2cOptions = {}) {
    super(options, { whoAmI: 0x19, celsiusDivisor: 326.8, celsiusOffset: 25, power: SLEEP });
  }
}

const ST1 = 0x02;
const DRDY = 0x01;
const FIELD = 0x03;
const ST2 = 0x09;
const HOFL = 0x08;
const MODE_REGISTER = 0x0a;
const POWER_DOWN = 0x00;
const FUSE_ROM = 0x0f;
const IS_16_BIT = 0x10;
const ADJUSTMENT = 0x10;
/** Milliseconds per sample of the continuous modes. */
const PERIODS: Readonly<Partial<Record<number, number>>> = { 0x02: 125, 0x06: 10 };
/** The sum of all axes has to stay below. */
const LIMIT_UT = 4912;

/**
 * The magnetometer in an MPU9250 or MPU9255. Its data stays as it is from the first byte that is
 * read of it to the read of ST2, and each sample is ready once. It changes modes in power-down only.
 */
export class VirtualAK8963 extends RegisterChip {
  readonly kind = "ak8963";
  readonly #isOnBus: () => boolean;
  #host: DeviceHost | undefined;
  #field: Axes = { x: 0, y: 0, z: 0 };
  /** ASAX to ASAZ. 128 stands for no adjustment. */
  #adjustment: readonly number[] = [128, 128, 128];
  #isHeld = false;
  #modeSinceMs = 0;
  /** In the current mode, up to the one in the registers. */
  #samples = 0;

  constructor(isOnBus: () => boolean = () => true) {
    super(0x0c);
    this.#isOnBus = isOnBus;
    this.registers[0x00] = 0x48;
  }

  connect(host: DeviceHost): void {
    this.#host = host;
  }

  /** In µT. */
  setField(x: number, y: number, z: number): void {
    this.#field = finiteAxes(x, y, z);
  }

  /** The bytes in the fuse ROM. The chip measures fields off by what they make up for. */
  setAdjustment(x: number, y: number, z: number): void {
    this.#adjustment = [x, y, z].map((value) => requireInteger("an adjustment", value, 0xff));
  }

  snapshot() {
    return { kind: this.kind, ...this.#field } as const;
  }

  override write(data: Uint8Array): void {
    if (!this.#isOnBus()) {
      return;
    }
    const previous = this.view.getUint8(MODE_REGISTER);
    super.write(data);
    if (data.length > 1 && data[0] === MODE_REGISTER) {
      this.#changeMode(previous);
    }
  }

  override read(into: Uint8Array): void {
    if (!this.#isOnBus()) {
      into.fill(0xff);
      return;
    }
    const first = this.pointer;
    super.read(into);
    const end = first + into.length;
    if (first <= ST2 && end > FIELD) {
      this.#isHeld = end <= ST2;
      this.registers[ST1] = 0;
    }
  }

  protected measure(): void {
    const control = this.view.getUint8(MODE_REGISTER);
    const mode = control & 0x0f;
    this.registers.set(mode === FUSE_ROM ? this.#adjustment : [0, 0, 0], ADJUSTMENT);
    const period = PERIODS[mode];
    if (this.#isHeld || period === undefined) {
      return;
    }
    const samples = Math.floor(((this.#host?.nowMs() ?? 0) - this.#modeSinceMs) / period);
    if (samples > this.#samples) {
      this.#samples = samples;
      this.#store(control & IS_16_BIT);
    }
  }

  #changeMode(previous: number): void {
    const next = this.view.getUint8(MODE_REGISTER) & 0x0f;
    const isRunning = (previous & 0x0f) !== POWER_DOWN;
    if (isRunning && next !== POWER_DOWN && next !== (previous & 0x0f)) {
      this.registers[MODE_REGISTER] = previous;
      return;
    }
    this.#modeSinceMs = this.#host?.nowMs() ?? 0;
    this.#samples = 0;
  }

  #store(resolution: number): void {
    const { x, y, z } = this.#field;
    const lsb = resolution === 0 ? 0.6 : 0.15;
    const counts = [x, y, z].map((field, axis) => {
      const adjustment = 1 + ((this.#adjustment[axis] ?? 0) - 128) / 256;
      return field / lsb / adjustment;
    });
    const overflows = Math.abs(x) + Math.abs(y) + Math.abs(z) >= LIMIT_UT;
    this.storeWords(FIELD, counts, true);
    this.registers[ST1] = DRDY;
    this.registers[ST2] = resolution | (overflows ? HOFL : 0);
  }
}

/** Its magnetometer is a chip of its own, to be attached to the same bus. */
abstract class VirtualNineAxisChip extends VirtualMotionChip {
  readonly magnetometer = new VirtualAK8963(() => (this.view.getUint8(BYPASS) & BYPASS_EN) !== 0);
}

export class VirtualMPU9250 extends VirtualNineAxisChip {
  readonly kind = "mpu9250";

  constructor(options: VirtualI2cOptions = {}) {
    super(options, { ...MPU6500_CHIP, whoAmI: 0x71 });
  }
}

export class VirtualMPU9255 extends VirtualNineAxisChip {
  readonly kind = "mpu9255";

  constructor(options: VirtualI2cOptions = {}) {
    super(options, { ...MPU6500_CHIP, whoAmI: 0x73 });
  }
}
