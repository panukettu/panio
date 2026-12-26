import { expect, test } from "bun:test";

import { type Hal, err, hz, ok } from "@0xp/panio/hal";
import { ADS1115, DS3231, INA219, MPU6050, PCA9685 } from "@0xp/panio/std";

import { createBoard, MockHal } from "./mock-hal.ts";

const { i2c0, pins } = createBoard(new MockHal().hal, 2);
const wiring = { sda: pins.GP4, scl: pins.GP5 };

function interruptWrite(hal: Hal, register: number, value: number, interrupt: () => void): Hal {
  return {
    ...hal,
    i2c: {
      ...hal.i2c,
      write: async (bus, address, data) => {
        const result = await hal.i2c.write(bus, address, data);
        if (data[0] === register && data[1] === value) interrupt();
        return result;
      },
    },
  };
}

test("MPU6050 checks the chip ID before writing, propagates I2C failures", async () => {
  const mock = new MockHal();
  const imu = new MPU6050(i2c0, wiring);
  imu.attachHal(mock.hal);
  expect(await imu.read()).toEqual(err("not_initialized"));
  expect(await imu.init()).toEqual(err("wrong_chip_id"));
  mock.i2cFault = "nack";
  expect(await imu.init()).toEqual(err("nack"));
  expect(mock.i2cWrites).toBeEmpty();
});

test("MPU6050 waits for wake and decodes all seven signed big-endian samples at configured ranges", async () => {
  const mock = new MockHal();
  mock.i2cRegisters[0x75] = 0x68;
  mock.i2cRegisters.set(
    [0x10, 0, 0xe0, 0, 0x08, 0, 0xfe, 0xac, 0x02, 0x8f, 0xfa, 0xe2, 0, 0],
    0x3b,
  );
  const imu = new MPU6050(i2c0, { ...wiring, address: 0x69, accelRangeG: 8, gyroRangeDps: 500 });
  imu.attachHal(mock.hal);
  expect(mock.i2cConfigs).toEqual([{ ...wiring, frequency: hz(400_000) }]);
  const init = imu.init();
  await mock.advance(49);
  expect(mock.i2cWrites).toEqual([{ address: 0x69, data: [0x6b, 1] }]);
  await mock.advance(1);
  expect(await init).toEqual(ok(undefined));
  expect(mock.i2cWrites.slice(1)).toEqual([
    { address: 0x69, data: [0x1b, 8] },
    { address: 0x69, data: [0x1c, 16] },
  ]);
  expect(await imu.read()).toEqual(
    ok({
      accelX: 1,
      accelY: -2,
      accelZ: 0.5,
      temperatureC: 35.53,
      gyroX: 10,
      gyroY: -20,
      gyroZ: 0,
    }),
  );
});

test("MPU6050 overlapping reads keep their own samples and fail cleanly on detach", async () => {
  const mock = new MockHal();
  mock.i2cRegisters[0x75] = 0x68;
  const imu = new MPU6050(i2c0, wiring);
  imu.attachHal(mock.hal);
  const init = imu.init();
  await mock.advance(50);
  expect(await init).toEqual(ok(undefined));
  mock.i2cRegisters[0x3b] = 0x40;
  const first = imu.read();
  mock.i2cRegisters[0x3b] = 0x20;
  expect(await Promise.all([first, imu.read()])).toMatchObject([
    { ok: true, value: { accelX: 1 } },
    { ok: true, value: { accelX: 0.5 } },
  ]);
  const pending = imu.read();
  imu.detachHal();
  expect(await pending).toEqual(err("bus_error"));
});

test("MPU6050 cannot finish initialization after reattachment", async () => {
  const mock = new MockHal();
  mock.i2cRegisters[0x75] = 0x68;
  const imu = new MPU6050(i2c0, wiring);
  const hal = interruptWrite(mock.hal, 0x1c, 0, () => {
    imu.detachHal();
    imu.attachHal(hal);
  });
  imu.attachHal(hal);
  const init = imu.init();
  await mock.advance(50);
  expect(await init).toEqual(err("bus_error"));
  expect(await imu.read()).toEqual(err("not_initialized"));
});

test.each([
  [0x52, 0],
  [0x72, 12],
  [0x69, 21],
  [0x23, 23],
] as const)("DS3231 decodes hour register %i, BCD and the century bit", async (raw, hours) => {
  const mock = new MockHal();
  mock.i2cRegisters.set([0x59, 0x43, raw, 3, 0x21, 0x92, 0x07]);
  const clock = new DS3231(i2c0, wiring);
  clock.attachHal(mock.hal);
  expect(await clock.read()).toEqual(
    ok({ year: 2107, month: 12, day: 21, hours, minutes: 43, seconds: 59 }),
  );
});

test("DS3231 refuses lost time, sets a 24h date with weekday, clears only OSF", async () => {
  const mock = new MockHal();
  mock.i2cRegisters[0x0f] = 0x8b;
  const clock = new DS3231(i2c0, wiring);
  clock.attachHal(mock.hal);
  expect(await clock.read()).toEqual(err("time_lost"));
  expect(await clock.set(2100, 1, 1, 23, 45, 56)).toEqual(ok(undefined));
  expect(mock.i2cWrites).toEqual([
    { address: 0x68, data: [0, 0x56, 0x45, 0x23, 6, 1, 0x81, 0] },
    { address: 0x68, data: [0x0f, 0x0b] },
  ]);
});

test.each([
  [1999, 12, 31, 23, 59, 59],
  [2200, 1, 1, 0, 0, 0],
  [2000, 0, 1, 0, 0, 0],
  [2000, 13, 1, 0, 0, 0],
  [2000, 1, 0, 0, 0, 0],
  [2000, 4, 31, 0, 0, 0],
  [2100, 2, 29, 0, 0, 0],
  [2023, 2, 29, 0, 0, 0],
  [2024, 2, 29, 24, 0, 0],
  [2024, 2, 29, 0, 60, 0],
  [2024, 2, 29, 0, 0, 60],
  [2024, 2, 29, 0, -1, 0],
  [2024, 2, 29, 0, 0, 0.5],
  [2024, 2, NaN, 0, 0, 0],
] as const)(
  "DS3231 rejects %i-%i-%i %i:%i:%i without writing time or OSF",
  async (year, month, day, hours, minutes, seconds) => {
    const mock = new MockHal();
    const clock = new DS3231(i2c0, wiring);
    clock.attachHal(mock.hal);
    expect(await clock.set(year, month, day, hours, minutes, seconds)).toEqual(err("invalid_time"));
    expect(mock.i2cWrites).toBeEmpty();
  },
);

test("INA219 reads two separate words, including negative shunt voltage and bus flags", async () => {
  const { hal } = new MockHal();
  const meter = new INA219(i2c0, wiring);
  const reads: number[] = [];
  meter.attachHal({
    ...hal,
    i2c: {
      ...hal.i2c,
      writeRead: async (_, address, reg, into) => {
        expect(address).toBe(0x40);
        expect(into).toHaveLength(2);
        reads.push(...reg);
        into.set(reg[0] === 1 ? [0xfc, 0x18] : [0x61, 0xab]);
        return ok(undefined);
      },
    },
  });
  const result = await meter.read();
  expect(reads).toEqual([1, 2]);
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.shuntVolts).toBeCloseTo(-0.01, 6);
    expect(result.value.busVolts).toBe(12.5);
    expect(result.value.currentAmps).toBeCloseTo(-0.1, 6);
    expect(result.value.powerWatts).toBeCloseTo(-1.25, 6);
  }
});

test.each([
  [0x80, 0, -4.096],
  [0xff, 0xff, -0.000125],
  [0x7f, 0xff, 4.095875],
] as const)(
  "ADS1115 reads signed samples with MSB %i after OS goes high",
  async (hi, lo, volts) => {
    const mock = new MockHal();
    const adc = new ADS1115(i2c0, wiring);
    let polls = 0;
    adc.attachHal({
      ...mock.hal,
      i2c: {
        ...mock.hal.i2c,
        writeRead: async (_, __, reg, into) => {
          if (reg[0] === 1) {
            polls += 1;
            into.set([polls === 1 ? 0x63 : 0xe3, 0x83]);
          } else {
            expect([...reg]).toEqual([0]);
            into.set([hi, lo]);
          }
          return ok(undefined);
        },
      },
    });
    const reading = adc.read(2);
    await mock.advance(8);
    expect(polls).toBe(0);
    expect(mock.i2cWrites).toEqual([{ address: 0x48, data: [1, 0xe3, 0x83] }]);
    await mock.advance(5);
    expect(await reading).toEqual(ok(volts));
    expect(polls).toBe(2);
  },
);

test("ADS1115 rejects channel 4 and times out on a busy converter", async () => {
  const mock = new MockHal();
  const adc = new ADS1115(i2c0, { ...wiring, rangeMv: 256 });
  adc.attachHal(mock.hal);
  expect(await adc.read(4)).toEqual(err("invalid_channel"));
  const reading = adc.read(0);
  await mock.advance(100);
  expect(await reading).toEqual(err("timeout"));
  expect(mock.i2cWrites).toEqual([{ address: 0x48, data: [1, 0xcb, 0x83] }]);
});

test.each([0, 1])("ADS1115 aborts when detached %i ms into a read", async (elapsed) => {
  const mock = new MockHal();
  mock.i2cRegisters[1] = 0x80;
  const adc = new ADS1115(i2c0, wiring);
  adc.attachHal(mock.hal);
  const reading = adc.read(0);
  if (elapsed > 0) await mock.advance(elapsed);
  adc.detachHal();
  await mock.advance(10);
  expect(await reading).toEqual(err("bus_error"));
});

test.each([0x20, 0xa0])(
  "PCA9685 stops initialization on detach at MODE1 write %i",
  async (mode) => {
    const mock = new MockHal();
    const pwm = new PCA9685(i2c0, wiring);
    const hal = interruptWrite(mock.hal, 0, mode, () => {
      pwm.detachHal();
      if (mode === 0xa0) pwm.attachHal(hal);
    });
    pwm.attachHal(hal);
    const init = pwm.init();
    await mock.advance(1);
    expect(await init).toEqual(err("bus_error"));
    expect(await pwm.setDuty(0, 1)).toEqual(err("not_initialized"));
  },
);

test("PCA9685 uses 4096 steps and full overrides at both rounded endpoints", async () => {
  const mock = new MockHal();
  const pwm = new PCA9685(i2c0, wiring);
  pwm.attachHal(mock.hal);
  const init = pwm.init();
  await mock.advance(1);
  expect(await init).toEqual(ok(undefined));
  for (const duty of [NaN, 0.00001, 1 / 4096, 0.75, 4095 / 4096, 0.99999]) {
    await pwm.setDuty(0, duty);
  }
  expect(mock.i2cWrites.slice(-6).map(({ data }) => data)).toEqual([
    [6, 0, 0, 0, 16],
    [6, 0, 0, 0, 16],
    [6, 0, 0, 1, 0],
    [6, 0, 0, 0, 12],
    [6, 0, 0, 255, 15],
    [6, 0, 16, 0, 0],
  ]);
});

test("PCA9685 sleeps before changing prescale and settles before restarting", async () => {
  const mock = new MockHal();
  const pwm = new PCA9685(i2c0, wiring);
  pwm.attachHal(mock.hal);
  expect(await pwm.setDuty(0, 0.5)).toEqual(err("not_initialized"));
  const init = pwm.init();
  await mock.advance(0.5);
  expect(mock.i2cWrites.map(({ data }) => data)).toEqual([
    [0, 0x30],
    [0xfe, 121],
    [0, 0x20],
  ]);
  await mock.advance(0.5);
  expect(await init).toEqual(ok(undefined));
  expect(mock.i2cWrites.at(-1)).toEqual({ address: 0x40, data: [0, 0xa0] });
  expect(await pwm.setDuty(16, 0)).toEqual(err("invalid_channel"));
  await pwm.setDuty(0, 0);
  await pwm.setDuty(1, 1);
  await pwm.setDuty(15, 0.5);
  await pwm.setPulseUs(3, 2400);
  expect(mock.i2cWrites.slice(4).map(({ data }) => data)).toEqual([
    [6, 0, 0, 0, 16],
    [10, 0, 16, 0, 0],
    [66, 0, 0, 0, 8],
    [18, 0, 0, 0xec, 1],
  ]);
});
