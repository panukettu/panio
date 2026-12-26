import {
  Bytes,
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

import type { HalDevice, I2cDeviceOptions } from "../types.ts";

export interface MPU6050Options extends I2cDeviceOptions {
  readonly accelRangeG?: 2 | 4 | 8 | 16;
  readonly gyroRangeDps?: 250 | 500 | 1000 | 2000;
}

export interface Mpu6050Reading {
  readonly accelX: f32;
  readonly accelY: f32;
  readonly accelZ: f32;
  readonly temperatureC: f32;
  readonly gyroX: f32;
  readonly gyroY: f32;
  readonly gyroZ: f32;
}

const ACCEL = {
  2: { select: 0, scale: 16_384 },
  4: { select: 1, scale: 8192 },
  8: { select: 2, scale: 4096 },
  16: { select: 3, scale: 2048 },
};

const GYRO = {
  250: { select: 0, scale: 131 },
  500: { select: 1, scale: 65.5 },
  1000: { select: 2, scale: 32.8 },
  2000: { select: 3, scale: 16.4 },
};

function signed(bytes: Bytes<14>, offset: number): number {
  return (((bytes.get(offset) << 8) | bytes.get(offset + 1)) << 16) >> 16;
}

function decode(bytes: Bytes<14>, accel: number, gyro: number): Mpu6050Reading {
  return {
    accelX: signed(bytes, 0) / accel,
    accelY: signed(bytes, 2) / accel,
    accelZ: signed(bytes, 4) / accel,
    temperatureC: signed(bytes, 6) / 340 + 36.53,
    gyroX: signed(bytes, 8) / gyro,
    gyroY: signed(bytes, 10) / gyro,
    gyroZ: signed(bytes, 12) / gyro,
  };
}

type Mpu6050Hal = Pick<Hal, "i2c" | "clock">;

export class MPU6050 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #accel;
  readonly #gyro;
  #hal: Mpu6050Hal | undefined;
  #initialized = false;

  constructor(bus: I2cBusRef, options: MPU6050Options) {
    const {
      sda,
      scl,
      address = 0x68,
      frequency = hz(400_000),
      accelRangeG = 2,
      gyroRangeDps = 250,
    } = options;
    this.#bus = bus;
    this.#config = { sda, scl, frequency };
    this.#address = address;
    this.#accel = ACCEL[accelRangeG];
    this.#gyro = GYRO[gyroRangeDps];
  }

  attachHal({ i2c, clock }: Hal): void {
    this.#hal = { i2c, clock };
    this.#initialized = false;
    i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#hal = undefined;
    this.#initialized = false;
  }

  async init(): Promise<Result<void, I2cError | "wrong_chip_id">> {
    this.#initialized = false;
    const hal = this.#hal;
    if (hal === undefined) {
      return err("bus_error");
    }
    const awake = await this.#wake(hal);
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    if (!awake.ok) {
      return awake;
    }
    await hal.clock.sleep(ms(50));
    return this.#hal === hal ? this.#setRanges(hal) : err("bus_error");
  }

  async read(): Promise<Result<Mpu6050Reading, I2cError | "not_initialized">> {
    const hal = this.#hal;
    if (!this.#initialized || hal === undefined) {
      return err("not_initialized");
    }
    const samples = new Bytes(14);
    const result = await hal.i2c.writeRead(
      this.#bus,
      this.#address,
      Uint8Array.of(0x3b),
      samples.raw(),
    );
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    return result.ok ? ok(decode(samples, this.#accel.scale, this.#gyro.scale)) : result;
  }

  async #wake(hal: Mpu6050Hal): Promise<Result<void, I2cError | "wrong_chip_id">> {
    const id = new Bytes(1);
    const result = await hal.i2c.writeRead(this.#bus, this.#address, Uint8Array.of(0x75), id.raw());
    if (this.#hal !== hal) {
      return err("bus_error");
    }
    if (!result.ok) {
      return result;
    }
    if (id.get(0) !== 0x68) {
      return err("wrong_chip_id");
    }
    return hal.i2c.write(this.#bus, this.#address, Uint8Array.of(0x6b, 1));
  }

  async #setRanges(hal: Mpu6050Hal): Promise<Result<void, I2cError>> {
    const settings = [
      Uint8Array.of(0x1b, this.#gyro.select << 3),
      Uint8Array.of(0x1c, this.#accel.select << 3),
    ];
    for (const data of settings) {
      const result = await hal.i2c.write(this.#bus, this.#address, data);
      if (this.#hal !== hal) {
        return err("bus_error");
      }
      if (!result.ok) {
        return result;
      }
    }
    this.#initialized = true;
    return ok(undefined);
  }
}
