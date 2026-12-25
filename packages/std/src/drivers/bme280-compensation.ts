import { type Bytes, asF32 } from "@0xp/panio/hal";

import type { Bme280Calibration, Bme280Reading, Bme280Samples } from "../types.ts";

function u16At(bytes: Bytes<number>, offset: number): number {
  return bytes.get(offset) | (bytes.get(offset + 1) << 8);
}

function i16At(bytes: Bytes<number>, offset: number): number {
  return (u16At(bytes, offset) << 16) >> 16;
}

function i8At(bytes: Bytes<number>, offset: number): number {
  return (bytes.get(offset) << 24) >> 24;
}

/** `main` holds registers 0x88..0xa1 and `humidity` holds 0xe1..0xe7. */
export function parseCalibration(main: Bytes<26>, humidity: Bytes<7>): Bme280Calibration {
  return {
    t1: u16At(main, 0),
    t2: i16At(main, 2),
    t3: i16At(main, 4),
    p1: u16At(main, 6),
    p2: i16At(main, 8),
    p3: i16At(main, 10),
    p4: i16At(main, 12),
    p5: i16At(main, 14),
    p6: i16At(main, 16),
    p7: i16At(main, 18),
    p8: i16At(main, 20),
    p9: i16At(main, 22),
    h1: main.get(25),
    h2: i16At(humidity, 0),
    h3: humidity.get(2),
    h4: (i8At(humidity, 3) << 4) | (humidity.get(4) & 0x0f),
    h5: (i8At(humidity, 5) << 4) | (humidity.get(4) >> 4),
    h6: i8At(humidity, 6),
  };
}

/** `data` holds registers 0xf7..0xfe. */
export function parseSamples(data: Bytes<8>): Bme280Samples {
  return {
    pressure: (data.get(0) << 12) | (data.get(1) << 4) | (data.get(2) >> 4),
    temperature: (data.get(3) << 12) | (data.get(4) << 4) | (data.get(5) >> 4),
    humidity: (data.get(6) << 8) | data.get(7),
  };
}

function fineTemperature({ t1, t2, t3 }: Bme280Calibration, adc: number): number {
  const linear = (adc / 16_384 - t1 / 1024) * t2;
  const offset = adc / 131_072 - t1 / 8192;
  return linear + offset * offset * t3;
}

function compensatePressure(cal: Bme280Calibration, adc: number, fine: number): number {
  const t = fine / 2 - 64_000;
  const offset = ((t * t * cal.p6) / 32_768 + t * cal.p5 * 2) / 4 + cal.p4 * 65_536;
  const gain = ((cal.p3 * t * t) / 524_288 + cal.p2 * t) / 524_288;
  const scale = (1 + gain / 32_768) * cal.p1;
  if (scale === 0) {
    return 0;
  }
  const p = ((1_048_576 - adc - offset / 4096) * 6250) / scale;
  return p + ((cal.p9 * p * p) / 2_147_483_648 + (p * cal.p8) / 32_768 + cal.p7) / 16;
}

function compensateHumidity(cal: Bme280Calibration, adc: number, fine: number): number {
  const t = fine - 76_800;
  const offset = cal.h4 * 64 + (cal.h5 / 16_384) * t;
  const slope = 1 + (cal.h6 / 67_108_864) * t * (1 + (cal.h3 / 67_108_864) * t);
  const h = (adc - offset) * (cal.h2 / 65_536) * slope;
  return Math.min(100, Math.max(0, h * (1 - (cal.h1 * h) / 524_288)));
}

/** Floating-point compensation formulas from the Bosch datasheet appendix. */
export function compensate(cal: Bme280Calibration, samples: Bme280Samples): Bme280Reading {
  const fine = fineTemperature(cal, samples.temperature);
  return {
    temperatureC: asF32(fine / 5120),
    pressurePa: asF32(compensatePressure(cal, samples.pressure, fine)),
    humidityPct: asF32(compensateHumidity(cal, samples.humidity, fine)),
  };
}
