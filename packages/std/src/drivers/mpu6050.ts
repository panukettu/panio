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

export class MPU6050 implements HalDevice {
  readonly #bus: I2cBusRef;
  readonly #address: u8;
  readonly #config: I2cConfig;
  readonly #accel;
  readonly #gyro;
  readonly #samples = new Bytes(14);
  #hal: Hal | undefined;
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

  attachHal(hal: Hal): void {
    this.#hal = hal;
    this.#initialized = false;
    hal.i2c.configure(this.#bus, this.#config);
  }

  detachHal(): void {
    this.#hal = undefined;
    this.#initialized = false;
  }

  async init(): Promise<Result<void, I2cError | "wrong_chip_id">> {
    this.#initialized = false;
    if (this.#hal === undefined) {
      return err("bus_error");
    }
    const awake = await this.#wake(this.#hal);
    if (!awake.ok) {
      return awake;
    }
    const gyro = await this.#write(0x1b, this.#gyro.select << 3);
    if (!gyro.ok) {
      return gyro;
    }
    const accel = await this.#write(0x1c, this.#accel.select << 3);
    this.#initialized = accel.ok;
    return accel;
  }

  async read(): Promise<Result<Mpu6050Reading, I2cError | "not_initialized">> {
    if (!this.#initialized || this.#hal === undefined) {
      return err("not_initialized");
    }
    const result = await this.#hal.i2c.writeRead(
      this.#bus,
      this.#address,
      Uint8Array.of(0x3b),
      this.#samples.raw(),
    );
    return result.ok ? ok(decode(this.#samples, this.#accel.scale, this.#gyro.scale)) : result;
  }

  async #wake({ i2c, clock }: Hal): Promise<Result<void, I2cError | "wrong_chip_id">> {
    const id = new Bytes(1);
    const result = await i2c.writeRead(this.#bus, this.#address, Uint8Array.of(0x75), id.raw());
    if (!result.ok) {
      return result;
    }
    if (id.get(0) !== 0x68) {
      return err("wrong_chip_id");
    }
    const wake = await this.#write(0x6b, 1);
    if (wake.ok) {
      await clock.sleep(ms(50));
    }
    return wake;
  }

  async #write(reg: u8, value: u8): Promise<Result<void, I2cError>> {
    return (
      this.#hal?.i2c.write(this.#bus, this.#address, Uint8Array.of(reg, value)) ?? err("bus_error")
    );
  }
}
