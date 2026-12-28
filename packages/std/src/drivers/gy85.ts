import {
  type I2cBusRef,
  type Result,
  type bool,
  type f32,
  type u16,
  type u32,
  err,
  ok,
} from "@0xp/panio/hal";

import type { I2cDeviceOptions } from "../types.ts";
import {
  RegisterSensor,
  type RegisterStep,
  type SensorInitError,
  type SensorReadError,
  int16,
} from "./mpu9xxx.ts";

export type ADXL345Options = I2cDeviceOptions;
export type QMC5883LOptions = I2cDeviceOptions;
export type ITG3205Options = I2cDeviceOptions;
export type BMP085Options = I2cDeviceOptions;

/** In g. */
export interface Adxl345Reading {
  readonly x: f32;
  readonly y: f32;
  readonly z: f32;
}

/** In µT. */
export interface Qmc5883lReading {
  readonly xUt: f32;
  readonly yUt: f32;
  readonly zUt: f32;
}

/** In degrees per second and degrees Celsius. */
export interface Itg3205Reading {
  readonly gx: f32;
  readonly gy: f32;
  readonly gz: f32;
  readonly tempC: f32;
}

export interface Bmp085Reading {
  readonly temperatureC: f32;
  readonly pressurePa: u32;
}

const G_PER_LSB = 0.0039;
const ADXL345_SETUP: readonly RegisterStep[] = [
  { kind: "expect", register: 0x00, values: [0xe5] },
  { kind: "write", register: 0x31, value: 0x08 }, // full resolution
  { kind: "write", register: 0x2d, value: 0x08 }, // measure at 100 Hz
  { kind: "wait", ms: 12 }, // the first sample takes 11.1 ms
];

const ACCELERATION: readonly RegisterStep[] = [{ kind: "read", register: 0x32, length: 6 }];

/** Accelerometer of the GY-85. */
export class ADXL345 extends RegisterSensor {
  constructor(bus: I2cBusRef, options: ADXL345Options) {
    super(bus, options, 0x53);
  }

  async init(): Promise<Result<void, SensorInitError>> {
    return this.setUp(ADXL345_SETUP);
  }

  async read(): Promise<Result<Adxl345Reading, SensorReadError>> {
    return this.sample(ACCELERATION, (bytes) =>
      ok({
        x: int16(bytes, 0, true) * G_PER_LSB,
        y: int16(bytes, 2, true) * G_PER_LSB,
        z: int16(bytes, 4, true) * G_PER_LSB,
      }),
    );
  }
}

const LSB_PER_MICROTESLA = 30;
const QMC5883L_SETUP: readonly RegisterStep[] = [
  { kind: "write", register: 0x0b, value: 0x01 }, // set/reset period
  { kind: "write", register: 0x09, value: 0x1d }, // continuous, 200 Hz, 8 G, oversampling 512
  { kind: "wait", ms: 10 },
];

/** The data and the status, with OVL when an axis has left the range. */
const FIELD: readonly RegisterStep[] = [{ kind: "read", register: 0x00, length: 7 }];
const STATUS = 6;
const OVL = 0x02;

function decodeField(bytes: Uint8Array): Result<Qmc5883lReading, "sensor_error"> {
  if (((bytes[STATUS] ?? 0) & OVL) !== 0) {
    return err("sensor_error");
  }
  return ok({
    xUt: int16(bytes, 0, true) / LSB_PER_MICROTESLA,
    yUt: int16(bytes, 2, true) / LSB_PER_MICROTESLA,
    zUt: int16(bytes, 4, true) / LSB_PER_MICROTESLA,
  });
}

/** Magnetometer of the GY-85. */
export class QMC5883L extends RegisterSensor {
  constructor(bus: I2cBusRef, options: QMC5883LOptions) {
    super(bus, options, 0x0d);
  }

  async init(): Promise<Result<void, SensorInitError>> {
    return this.setUp(QMC5883L_SETUP);
  }

  /** Fails with `sensor_error` in a field beyond the range. */
  async read(): Promise<Result<Qmc5883lReading, SensorReadError>> {
    return this.sample(FIELD, decodeField);
  }
}

const LSB_PER_DPS = 14.375;
const ITG3205_SETUP: readonly RegisterStep[] = [
  { kind: "write", register: 0x3e, value: 0x01 }, // clock from the X gyro's PLL
  { kind: "write", register: 0x16, value: 0x18 }, // 2000 degrees per second, 256 Hz low-pass
  { kind: "wait", ms: 50 },
];

const ROTATION: readonly RegisterStep[] = [{ kind: "read", register: 0x1b, length: 8 }];

/** Gyroscope of the GY-85. */
export class ITG3205 extends RegisterSensor {
  constructor(bus: I2cBusRef, options: ITG3205Options) {
    super(bus, options, 0x68);
  }

  async init(): Promise<Result<void, SensorInitError>> {
    return this.setUp(ITG3205_SETUP);
  }

  async read(): Promise<Result<Itg3205Reading, SensorReadError>> {
    return this.sample(ROTATION, (bytes) =>
      ok({
        gx: int16(bytes, 2) / LSB_PER_DPS,
        gy: int16(bytes, 4) / LSB_PER_DPS,
        gz: int16(bytes, 6) / LSB_PER_DPS,
        tempC: 35 + (int16(bytes, 0) + 13_200) / 280,
      }),
    );
  }
}

/** Factory trimming values, named as in the datasheet. */
interface Bmp085Calibration {
  readonly ac1: number;
  readonly ac2: number;
  readonly ac3: number;
  readonly ac4: number;
  readonly ac5: number;
  readonly ac6: number;
  readonly b1: number;
  readonly b2: number;
  readonly mc: number;
  readonly md: number;
}

function uint16(bytes: Uint8Array, offset: number): u16 {
  return int16(bytes, offset) & 0xff_ff;
}

function parseCalibration(bytes: Uint8Array): Bmp085Calibration {
  return {
    ac1: int16(bytes, 0),
    ac2: int16(bytes, 2),
    ac3: int16(bytes, 4),
    ac4: uint16(bytes, 6),
    ac5: uint16(bytes, 8),
    ac6: uint16(bytes, 10),
    b1: int16(bytes, 12),
    b2: int16(bytes, 14),
    mc: int16(bytes, 18),
    md: int16(bytes, 20),
  };
}

/** Bosch's integer compensation without oversampling: the same bits as on the device. */
function heatOf({ ac5, ac6, mc, md }: Bmp085Calibration, raw: number): number {
  const x1 = Math.imul(raw - ac6, ac5) >> 15;
  const divisor = x1 + md;
  return divisor === 0 ? x1 : x1 + Math.trunc((mc * 2048) / divisor);
}

function correct(p: number): u32 {
  const high = (p | 0) >> 8;
  const second = (Math.imul(Math.imul(high, high), 3038) >> 16) + (Math.imul(-7357, p) >> 16);
  return (p + ((second + 3791) >> 4)) >>> 0;
}

function pressureOf(cal: Bmp085Calibration, raw: number, heat: number): u32 {
  const b6 = heat - 4000;
  const square = Math.imul(b6, b6) >> 12;
  const x3 = (Math.imul(cal.b2, square) >> 11) + (Math.imul(cal.ac2, b6) >> 11);
  const b3 = (cal.ac1 * 4 + x3 + 2) >> 2;
  const slope = (Math.imul(cal.ac3, b6) >> 13) + (Math.imul(cal.b1, square) >> 16);
  const b4 = (Math.imul(cal.ac4, ((slope + 2) >> 2) + 32_768) >>> 0) >>> 15;
  if (b4 === 0) {
    return 0;
  }
  const b7 = Math.imul(raw - b3, 50_000) >>> 0;
  return correct(b7 < 0x80_00_00_00 ? Math.floor((b7 * 2) / b4) : Math.floor(b7 / b4) * 2);
}

const CALIBRATION_BYTES = 22;
const BMP085_SETUP: readonly RegisterStep[] = [
  { kind: "expect", register: 0xd0, values: [0x55] },
  { kind: "read", register: 0xaa, length: CALIBRATION_BYTES },
];

/** The datasheet's check of the transfer: no word is 0 or 0xFFFF. */
function isCalibration(bytes: Uint8Array): bool {
  const words = Array.from({ length: CALIBRATION_BYTES / 2 }, (_, index) =>
    uint16(bytes, 2 * index),
  );
  return words.every((word) => word !== 0 && word !== 0xff_ff);
}

/** A conversion takes up to 4.5 ms, and a wait may end 1 ms early. */
const TEMPERATURE_AND_PRESSURE: readonly RegisterStep[] = [
  { kind: "write", register: 0xf4, value: 0x2e },
  { kind: "wait", ms: 6 },
  { kind: "read", register: 0xf6, length: 2 },
  { kind: "write", register: 0xf4, value: 0x34 },
  { kind: "wait", ms: 6 },
  { kind: "read", register: 0xf6, length: 3 },
];

/** Barometer of the GY-85. Also drives the BMP180. */
export class BMP085 extends RegisterSensor {
  #calibration = parseCalibration(new Uint8Array(CALIBRATION_BYTES));

  constructor(bus: I2cBusRef, options: BMP085Options) {
    super(bus, options, 0x77);
  }

  /** Fails with `sensor_error` when the chip holds no valid calibration. */
  async init(): Promise<Result<void, SensorInitError>> {
    return this.setUp(BMP085_SETUP, (bytes) => {
      this.#calibration = parseCalibration(bytes);
      return isCalibration(bytes);
    });
  }

  async read(): Promise<Result<Bmp085Reading, SensorReadError>> {
    return this.sample(TEMPERATURE_AND_PRESSURE, (bytes) => {
      const heat = heatOf(this.#calibration, uint16(bytes, 0));
      return ok({
        temperatureC: ((heat + 8) >> 4) / 10,
        pressurePa: pressureOf(this.#calibration, uint16(bytes, 2), heat),
      });
    });
  }
}
