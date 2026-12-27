import { asI16 } from "@0xp/panio/hal";

import type { MotionReading, VirtualI2cDevice, VirtualI2cOptions } from "../types.ts";
import { requireFinite } from "./registers.ts";

/** Byte registers behind a pointer that moves on with every byte. */
export abstract class RegisterChip implements VirtualI2cDevice {
  abstract readonly kind: string;
  readonly address: number;
  protected readonly registers = new Uint8Array(256);
  protected readonly view = new DataView(this.registers.buffer);
  protected pointer = 0;

  constructor(address: number) {
    this.address = address;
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

const MODE_REGISTER = 0x0a;
const CONTINUOUS_MODES: readonly number[] = [0x02, 0x06];
const IS_16_BIT = 0x10;
const FIELD = 0x03;
const ST2 = 0x09;

/**
 * The magnetometer in an MPU9250 or MPU9255. Its data stays as it is from the first byte that is
 * read of it to the read of ST2.
 */
export class VirtualAK8963 extends RegisterChip {
  readonly kind = "ak8963";
  readonly #isOnBus: () => boolean;
  #field: Axes = { x: 0, y: 0, z: 0 };
  #isHeld = false;

  constructor(isOnBus: () => boolean = () => true) {
    super(0x0c);
    this.#isOnBus = isOnBus;
    this.registers[0x00] = 0x48;
  }

  /** In µT. */
  setField(x: number, y: number, z: number): void {
    this.#field = finiteAxes(x, y, z);
  }

  snapshot() {
    return { kind: this.kind, ...this.#field } as const;
  }

  override write(data: Uint8Array): void {
    if (this.#isOnBus()) {
      super.write(data);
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
    }
  }

  protected measure(): void {
    const mode = this.view.getUint8(MODE_REGISTER);
    if (this.#isHeld || !CONTINUOUS_MODES.includes(mode & 0x0f)) {
      return;
    }
    const { x, y, z } = this.#field;
    const lsb = (mode & IS_16_BIT) === 0 ? 0.6 : 0.15;
    this.storeWords(FIELD, [x / lsb, y / lsb, z / lsb], true);
    this.registers[ST2] = mode & IS_16_BIT;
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
