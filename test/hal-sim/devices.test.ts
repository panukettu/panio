import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { err, hz, ok } from "@0xp/panio/hal";
import {
  AutoDevices,
  type SimEvent,
  VirtualADS1115,
  VirtualDS3231,
  VirtualINA219,
  VirtualMPU6050,
  VirtualPCA9685,
  createSimBoard,
  SimRunner,
} from "@0xp/panio/hal-sim";
import { ADS1115, DS3231, INA219, MPU6050, PCA9685 } from "@0xp/panio/std";

function setup() {
  const { board, sim } = createSimBoard("pico", new AutoDevices());
  const events: SimEvent[] = [];
  sim.subscribe((event) => {
    events.push(event);
  });
  return { sim, board, events, wiring: { sda: sim.pin("GP4"), scl: sim.pin("GP5") } };
}

test("PWM stop releases the channel and emits a low pin change", () => {
  const { sim, board, events } = setup();
  const pin = sim.pin("GP6");
  board.hal.pwm.configure(pin, hz(50));
  board.hal.pwm.setDuty(pin, 0.5);
  board.hal.pwm.stop(pin);
  expect(sim.snapshot().pins.find(({ id }) => id === 6)).toMatchObject({
    level: false,
    pwmDuty: null,
    pwmHz: null,
  });
  expect(events.at(-1)).toMatchObject({
    type: "pin_change",
    pinId: 6,
    level: false,
    mode: "output",
  });
  sim.dispose();
});

test.each([
  [0x68, [0x75], "mpu6050"],
  [0x68, [0x6b, 1], "mpu6050"],
  [0x68, [0x0f], "ds3231"],
  [0x68, [0, 0x05], "ds3231"],
  [0x68, [0, 0, 0, 0, 6, 1, 1, 0], "ds3231"],
  [0x40, [1], "ina219"],
  [0x40, [2], "ina219"],
  [0x4f, [0, 0x39, 0x9f], "ina219"],
  [0x40, [0, 0x30], "pca9685"],
  [0x4f, [0xfe, 121], "pca9685"],
  [0x48, [1, 0xc3, 0x83], "ads1115"],
  [0x4b, [1, 0xd3, 0x83], "ads1115"],
  [0x48, [1], "ina219"],
  [0x48, [0, 0x30], "pca9685"],
  [0x50, [0, 0x10], "pca9685"],
  [0x68, [0, 0x30], "pca9685"],
  [0x69, [0, 0x20], "pca9685"],
  [0x76, [0, 0x30], "pca9685"],
  [0x7f, [0xfe, 121], "pca9685"],
] as const)("first transfer to %i with %p selects %s", async (address, bytes, kind) => {
  const { sim, board, events } = setup();
  expect(await board.hal.i2c.write(board.i2c0, address, Uint8Array.from(bytes))).toEqual(
    ok(undefined),
  );
  expect(events[0]).toMatchObject({ type: "device_attached", kind });
  sim.dispose();
});

test("unknown transfers leave shared addresses available", async () => {
  const { sim, board } = setup();
  for (const address of [0x40, 0x48, 0x68]) {
    expect(await board.hal.i2c.write(board.i2c0, address, Uint8Array.of(0x55))).toEqual(
      err("nack"),
    );
  }
  expect(await board.hal.i2c.write(board.i2c0, 0x40, Uint8Array.of(0, 1))).toEqual(err("nack"));
  sim.dispose();
});

test("virtual MPU6050 tracks range selection, signed motion and temperature", async () => {
  const { sim, board, wiring } = setup();
  const sensor = new VirtualMPU6050({ address: 0x69 });
  sensor.setAccel(1, -2, 0.25);
  sensor.setGyro(-100, 50, 0);
  sensor.setTemperature(26.53);
  sim.attachI2c(0, sensor);
  const imu = new MPU6050(board.i2c0, {
    ...wiring,
    address: 0x69,
    accelRangeG: 16,
    gyroRangeDps: 2000,
  });
  imu.attachHal(board.hal);
  const init = imu.init();
  await sim.advance(50);
  expect(await init).toEqual(ok(undefined));
  const result = await imu.read();
  expect(result).toMatchObject({
    ok: true,
    value: { accelX: 1, accelY: -2, accelZ: 0.25, temperatureC: 26.53, gyroZ: 0 },
  });
  if (result.ok) {
    expect(result.value.gyroX).toBeCloseTo(-100);
    expect(result.value.gyroY).toBeCloseTo(50);
  }
  sim.dispose();
});

test("A new virtual DS3231 reports lost time until given a valid date", async () => {
  const { sim, board, wiring } = setup();
  const clock = new DS3231(board.i2c0, wiring);
  clock.attachHal(board.hal);
  expect(await clock.read()).toEqual(err("time_lost"));
  expect(await clock.set(2100, 2, 29, 0, 0, 0)).toEqual(err("invalid_time"));
  expect(await clock.read()).toEqual(err("time_lost"));
  expect(await clock.set(2000, 2, 29, 0, 0, 0)).toEqual(ok(undefined));
  expect(await clock.read()).toEqual(
    ok({ year: 2000, month: 2, day: 29, hours: 0, minutes: 0, seconds: 0 }),
  );
  sim.dispose();
});

test("A virtual DS3231 with an initial time starts with a running oscillator", () => {
  const time = { year: 2199, month: 12, day: 31, hours: 23, minutes: 59, seconds: 59 };
  expect(new VirtualDS3231({ time }).state()).toMatchObject({ ...time, timeLost: false });
});

test("virtual DS3231 ticks on the stepped clock and clears oscillator stop after set", async () => {
  const { sim, board, wiring } = setup();
  const rtc = new VirtualDS3231();
  rtc.setTime({ year: 2099, month: 12, day: 31, hours: 23, minutes: 59, seconds: 59 });
  sim.attachI2c(0, rtc);
  const clock = new DS3231(board.i2c0, wiring);
  clock.attachHal(board.hal);
  await sim.advance(1000);
  expect(await clock.read()).toEqual(
    ok({ year: 2100, month: 1, day: 1, hours: 0, minutes: 0, seconds: 0 }),
  );
  rtc.setTimeLost(true);
  expect(await clock.read()).toEqual(err("time_lost"));
  expect(await clock.set(2024, 2, 29, 12, 34, 56)).toEqual(ok(undefined));
  expect(await clock.read()).toEqual(
    ok({ year: 2024, month: 2, day: 29, hours: 12, minutes: 34, seconds: 56 }),
  );
  sim.dispose();
});

test("virtual INA219 uses a custom resistor for reverse current", async () => {
  const { sim, board, wiring } = setup();
  const sensor = new VirtualINA219({ shuntOhms: 0.05 });
  sim.attachI2c(0, sensor);
  sensor.setPower(12, -2);
  const meter = new INA219(board.i2c0, { ...wiring, shuntOhms: 0.05 });
  meter.attachHal(board.hal);
  expect(await meter.read()).toMatchObject({
    ok: true,
    value: { busVolts: 12, currentAmps: -2, powerWatts: -24 },
  });
  sim.dispose();
});

test("virtual ADS1115 chooses the requested input and saturates to the selected PGA range", async () => {
  const { sim, board, wiring } = setup();
  const sensor = new VirtualADS1115();
  sim.attachI2c(0, sensor);
  sensor.setChannelVoltage(0, -0.01);
  sensor.setChannelVoltage(3, 1.5);
  const adc = new ADS1115(board.i2c0, { ...wiring, rangeMv: 512 });
  adc.attachHal(board.hal);
  const first = adc.read(0);
  await sim.advance(9);
  expect(await first).toEqual(ok(-0.01));
  const last = adc.read(3);
  await sim.advance(9);
  expect(await last).toEqual(ok((0.512 * 32767) / 32768));
  sim.dispose();
});

test("Concurrent ADS1115 reads use separate conversions in channel request order", async () => {
  const { sim, board, wiring } = setup();
  const sensor = new VirtualADS1115();
  sensor.setChannelVoltage(0, 1);
  sensor.setChannelVoltage(1, 2);
  sim.attachI2c(0, sensor);
  const adc = new ADS1115(board.i2c0, wiring);
  adc.attachHal(board.hal);
  const readings = Promise.all([adc.read(0), adc.read(1)]);
  await sim.advance(18);
  expect(await readings).toEqual([ok(1), ok(2)]);
  sim.dispose();
});

function readWord(device: VirtualADS1115, register: number): number {
  const bytes = new Uint8Array(2);
  device.write(Uint8Array.of(register));
  device.read(bytes);
  return new DataView(bytes.buffer).getUint16(0);
}

test.each([
  [0, 125_000],
  [1, 62_500],
  [2, 31_250],
  [3, 15_625],
  [4, 7813],
  [5, 4000],
  [6, 2106],
  [7, 1163],
] as const)("ADS1115 DR %i completes after %i µs", async (rate, delayUs) => {
  const { sim } = setup();
  const sensor = new VirtualADS1115();
  sim.attachI2c(0, sensor);
  sensor.write(Uint8Array.of(1, 0xc3, (rate << 5) | 3));
  await sim.advanceUs(delayUs - 1);
  expect(readWord(sensor, 1) & 0x80_00).toBe(0);
  await sim.advanceUs(1);
  expect(readWord(sensor, 1) & 0x80_00).toBe(0x80_00);
  sim.dispose();
});

test("ADS1115 holds the voltage at completion even before the first register read", async () => {
  const { sim } = setup();
  const sensor = new VirtualADS1115();
  sim.attachI2c(0, sensor);
  sensor.write(Uint8Array.of(1, 0xc3, 0x83));
  await sim.advance(4);
  sensor.setChannelVoltage(0, 1);
  await sim.advance(5);
  sensor.setChannelVoltage(0, 2);
  expect(readWord(sensor, 0)).toBe(8000);
  sim.dispose();
});

function readByte(device: VirtualPCA9685, register: number): number | undefined {
  const bytes = new Uint8Array(1);
  device.write(Uint8Array.of(register));
  device.read(bytes);
  return bytes[0];
}

test("PCA9685 powers up asleep and accepts PRE_SCALE writes only in sleep", () => {
  const device = new VirtualPCA9685();
  expect(readByte(device, 0)).toBe(0x11);
  device.write(Uint8Array.of(0xfe, 121));
  expect(readByte(device, 0xfe)).toBe(121);
  device.write(Uint8Array.of(0, 0x20));
  device.write(Uint8Array.of(0xfe, 50));
  expect(readByte(device, 0xfe)).toBe(121);
});

test("Writing a one clears RESTART only while the PCA9685 is awake", () => {
  const device = new VirtualPCA9685();
  device.write(Uint8Array.of(0, 0xb0));
  expect(readByte(device, 0)).toBe(0xb0);
  device.write(Uint8Array.of(0, 0x20));
  expect(readByte(device, 0)).toBe(0xa0);
  device.write(Uint8Array.of(0, 0xa0));
  expect(readByte(device, 0)).toBe(0x20);
});

test("PCA9685 exposes independent channel duties including override bits", async () => {
  const { sim, board, wiring, events } = setup();
  const device = new VirtualPCA9685();
  sim.attachI2c(0, device);
  const pwm = new PCA9685(board.i2c0, wiring);
  pwm.attachHal(board.hal);
  const init = pwm.init();
  await sim.advance(1);
  expect(await init).toEqual(ok(undefined));
  await pwm.setDuty(0, 0.5);
  await pwm.setDuty(1, 1);
  await pwm.setDuty(2, 1);
  await pwm.setDuty(2, 0);
  expect(device.channelDuty(0)).toBeCloseTo(0.5, 3);
  expect(device.channelDuty(1)).toBe(1);
  expect(device.channelDuty(2)).toBe(0);
  expect(events.at(-1)).toMatchObject({
    type: "peripheral_change",
    kind: "pca9685",
    deviceId: "i2c0:0x40",
  });
  sim.dispose();
});

test("controller changes reach auto-attached sensors, subscribers and snapshots", async () => {
  const { sim, board, wiring, events } = setup();
  const imu = new MPU6050(board.i2c0, wiring);
  imu.attachHal(board.hal);
  const init = imu.init();
  await sim.advance(50);
  expect(await init).toEqual(ok(undefined));
  sim.setMpu6050("i2c0:0x68", { accelY: -1 });
  expect(await imu.read()).toMatchObject({ ok: true, value: { accelY: -1 } });
  expect(events.at(-1)).toMatchObject({ type: "peripheral_change", kind: "mpu6050", accelY: -1 });
  expect(sim.snapshot().peripherals).toMatchObject([
    { deviceId: "i2c0:0x68", kind: "mpu6050", accelY: -1 },
  ]);
  sim.dispose();
});

const APP = `import {board} from "@0xp/panio/board";
const {i2c0,i2c1,hal} = board;
await hal.i2c.write(i2c0,0x68,Uint8Array.of(0x75));
await hal.i2c.write(i2c1,0x68,Uint8Array.of(0x0f));
await hal.i2c.write(i2c0,0x40,Uint8Array.of(1));
await hal.i2c.write(i2c0,0x48,Uint8Array.of(1,0xc3,0x83));`;

test("worker commands update peripherals by bus and address", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "panio-peripherals-"));
  const runner = new SimRunner({ projectRoot, board: "pico", clock: "stepped", watch: false });
  try {
    await Bun.write(path.join(projectRoot, "src/main.ts"), APP);
    await runner.start();
    expect(runner.appError).toBeUndefined();
    await runner.send({ type: "setMpu6050", deviceId: "i2c0:0x68", reading: { gyroZ: 50 } });
    await runner.send({
      type: "setDs3231",
      deviceId: "i2c1:0x68",
      time: { year: 2031, month: 12, day: 24, hours: 20, minutes: 45, seconds: 0 },
      timeLost: true,
    });
    await runner.send({
      type: "setIna219",
      deviceId: "i2c0:0x40",
      reading: { busVolts: 5, currentAmps: 2 },
    });
    await runner.send({ type: "setAds1115", deviceId: "i2c0:0x48", channel: 2, volts: 3.3 });
    const snapshot = await runner.snapshot();
    expect(snapshot.peripherals).toMatchObject([
      { kind: "mpu6050", gyroZ: 50 },
      { kind: "ds3231", year: 2031, timeLost: true },
      { kind: "ina219", busVolts: 5, currentAmps: 2 },
      { kind: "ads1115", voltages: [0, 0, 3.3, 0] },
    ]);
  } finally {
    await runner.stop();
    await rm(projectRoot, { recursive: true });
  }
});
