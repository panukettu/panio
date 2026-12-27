import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { err, ok } from "@0xp/panio/hal";
import {
  AutoDevices,
  type SimEvent,
  SimRunner,
  VirtualHX711,
  VirtualLD2410C,
  createSimBoard,
} from "@0xp/panio/hal-sim";
import {
  AS5600,
  GC9A01,
  HX711,
  INA219,
  INA226,
  INA3221,
  LD2410C,
  MT6701,
  SSD1306,
} from "@0xp/panio/std";

function setup() {
  const { board, sim } = createSimBoard("pico", new AutoDevices());
  const events: SimEvent[] = [];
  sim.subscribe((event) => {
    events.push(event);
  });
  const settle = async <T>(operation: Promise<T>, durationMs: number) => {
    await sim.advance(durationMs);
    return operation;
  };
  const isWaiting = async (operation: Promise<unknown>) =>
    (await Promise.race([operation, Promise.resolve("waiting")])) === "waiting";
  const wiring = { sda: sim.pin("GP4"), scl: sim.pin("GP5") };
  return { board, sim, events, settle, isWaiting, wiring };
}

test.each([
  [72, 40],
  [128, 32],
  [128, 64],
])("A detected SSD1306 is as large as its %p x %p glass", async (width, height) => {
  const { board, sim, wiring } = setup();
  const oled = new SSD1306(board.i2c0, { ...wiring, width, height });
  oled.attachHal(board.hal);
  expect(await oled.init()).toEqual(ok(undefined));
  oled.canvas.rect(0, 0, width, height, 1);
  expect(await oled.flush()).toEqual(ok(undefined));
  const pixels = [...oled.canvas.raw()];
  expect(pixels.some((byte) => byte !== 0)).toBe(true);
  expect(sim.snapshot().displays).toMatchObject([
    { deviceId: "i2c0:0x3c", kind: "ssd1306", width, height, displayOn: true, pixels },
  ]);
  await sim.dispose();
});

test("SSD1306 takes the byte after 0xAD as the IREF selection", async () => {
  const { board, sim, wiring } = setup();
  const oled = new SSD1306(board.i2c0, { ...wiring, width: 72, height: 40 });
  oled.attachHal(board.hal);
  await oled.init();
  await board.hal.i2c.write(board.i2c0, 0x3c, Uint8Array.of(0, 0xad, 0xae, 0xa7));
  expect(sim.snapshot().displays).toMatchObject([{ displayOn: true, inverted: true }]);
  await sim.dispose();
});

test("A GC9A01 is detected by its first command and shows what the app flushes", async () => {
  const { board, sim, events, settle } = setup();
  const lcd = new GC9A01(board.spi0, {
    sck: sim.pin("GP18"),
    mosi: sim.pin("GP19"),
    cs: sim.pin("GP17"),
    dc: sim.pin("GP20"),
    rst: sim.pin("GP21"),
  });
  lcd.attachHal(board.hal);
  expect(await settle(lcd.init(), 270)).toEqual(ok(undefined));
  lcd.canvas.rect(10, 20, 30, 40, 0xf8_00);
  expect(await lcd.flush()).toEqual(ok(undefined));
  const [display, ...others] = sim.snapshot().displays;
  expect(others).toBeEmpty();
  expect(display).toMatchObject({
    ...{ deviceId: "spi0:cs17", kind: "gc9a01", format: "rgb565" },
    ...{ width: 240, height: 240, displayOn: true },
  });
  expect(Uint8Array.from(display?.pixels ?? [])).toEqual(Uint8Array.from(lcd.canvas.raw()));
  expect(events.at(-1)).toMatchObject({ type: "display_frame", deviceId: "spi0:cs17" });
  await sim.dispose();
});

test("INA219, INA226 and INA3221 on one bus are told apart and read what the sim sets", async () => {
  const { board, sim, events, settle, wiring } = setup();
  const old = new INA219(board.i2c0, { ...wiring, address: 0x40 });
  const single = new INA226(board.i2c0, { ...wiring, address: 0x48 });
  const triple = new INA3221(board.i2c0, { ...wiring, address: 0x41 });
  for (const meter of [old, single, triple]) {
    meter.attachHal(board.hal);
  }
  await settle(Promise.all([old.read(), single.read(), triple.read(1)]), 10);
  sim.setIna219("i2c0:0x40", { busVolts: 5, currentAmps: 1 });
  sim.setIna226("i2c0:0x48", { busVolts: 12, currentAmps: -0.7 });
  expect(events.at(-1)).toMatchObject({
    ...{ type: "peripheral_change", deviceId: "i2c0:0x48", kind: "ina226" },
    ...{ busVolts: 12, currentAmps: -0.7 },
  });
  sim.setIna3221("i2c0:0x41", 2, { busVolts: 3.304, currentAmps: 0.4 });
  sim.setIna3221("i2c0:0x41", 2, { currentAmps: 1.2 });
  const none = { busVolts: 0, currentAmps: 0 };
  const channels = [none, { busVolts: 3.304, currentAmps: 1.2 }, none];
  expect(events.at(-1)).toMatchObject({ type: "peripheral_change", kind: "ina3221", channels });
  expect(sim.snapshot().peripherals).toEqual([
    { deviceId: "i2c0:0x40", kind: "ina219", busVolts: 5, currentAmps: 1 },
    {
      ...{ deviceId: "i2c0:0x48", kind: "ina226", busVolts: 12, currentAmps: -0.7 },
      shuntVolts: expect.closeTo(-0.07, 9),
    },
    { deviceId: "i2c0:0x41", kind: "ina3221", channels },
  ]);
  const readings = [await old.read(), await single.read(), await triple.read(2)];
  expect(readings).toMatchObject([
    { value: { busVolts: 5, currentAmps: expect.closeTo(1, 6) } },
    { value: { busVolts: 12, currentAmps: expect.closeTo(-0.7, 6) } },
    { value: { busVolts: expect.closeTo(3.304, 6), currentAmps: expect.closeTo(1.2, 6) } },
  ]);
  await sim.dispose();
});

test("MT6701 and AS5600 are detected and read the angle that the sim sets", async () => {
  const { board, sim, events, wiring } = setup();
  const knob = new MT6701(board.i2c0, wiring);
  const joint = new AS5600(board.i2c0, wiring);
  knob.attachHal(board.hal);
  joint.attachHal(board.hal);
  expect(await knob.read()).toEqual(ok({ raw: 0, degrees: 0 }));
  expect(await joint.read()).toMatchObject({ ok: true, value: { raw: 0, magnetDetected: true } });
  sim.setMt6701("i2c0:0x06", -90);
  sim.setAs5600("i2c0:0x36", 90);
  sim.setAs5600("i2c0:0x36", 180, { tooWeak: true });
  const magnet = { detected: true, tooWeak: true, tooStrong: false };
  const angles = [
    { deviceId: "i2c0:0x06", kind: "mt6701", raw: 12_288, degrees: 270 },
    { deviceId: "i2c0:0x36", kind: "as5600", raw: 2048, degrees: 180, magnet },
  ] as const;
  expect(sim.snapshot().peripherals).toEqual(angles);
  expect(events.at(-1)).toMatchObject({ type: "peripheral_change", ...angles[1] });
  expect(await knob.read()).toEqual(ok({ raw: 12_288, degrees: 270 }));
  expect(await joint.read()).toMatchObject({ value: { degrees: 180, magnetTooWeak: true } });
  expect(() => sim.setMt6701("i2c0:0x36", 0)).toThrow("no VirtualMT6701 is attached as i2c0:0x36");
  await sim.dispose();
});

const APP = `import {board} from "@0xp/panio/board";
const {i2c0,hal} = board;
await hal.i2c.write(i2c0,0x40,Uint8Array.of(0,0x41,0x27));
await hal.i2c.write(i2c0,0x41,Uint8Array.of(0,0x71,0x27));
await hal.i2c.write(i2c0,0x06,Uint8Array.of(3));
await hal.i2c.write(i2c0,0x36,Uint8Array.of(0x0b));`;

test("worker commands set the power monitors and encoders", async () => {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "panio-stash-"));
  const runner = new SimRunner({ projectRoot, board: "pico", clock: "stepped", watch: false });
  const reading = { busVolts: 5, currentAmps: 2 };
  const magnet = { detected: false };
  try {
    await Bun.write(path.join(projectRoot, "src/main.ts"), APP);
    await runner.start();
    await runner.send({ type: "setIna226", deviceId: "i2c0:0x40", reading });
    await runner.send({ type: "setIna3221", deviceId: "i2c0:0x41", channel: 3, reading });
    await runner.send({ type: "setMt6701", deviceId: "i2c0:0x06", degrees: 45 });
    await runner.send({ type: "setAs5600", deviceId: "i2c0:0x36", degrees: 90, magnet });
    expect((await runner.snapshot()).peripherals).toMatchObject([
      { kind: "ina226", ...reading },
      { kind: "ina3221", channels: [{}, {}, reading] },
      { kind: "mt6701", degrees: 45 },
      { kind: "as5600", degrees: 90, magnet },
    ]);
  } finally {
    await runner.stop();
    await rm(projectRoot, { recursive: true });
  }
});

function wireScale() {
  const base = setup();
  const { board, sim } = base;
  const [dout, sck] = [sim.pin("GP11"), sim.pin("GP10")];
  const scale = new HX711(dout, sck);
  scale.attachHal(board.hal);
  const isReady = () => !board.hal.gpio.read(dout);
  return { ...base, dout, sck, scale, isReady };
}

test("An attached HX711 is read and tared through its pins", async () => {
  const { sim, scale, settle } = wireScale();
  const { device } = sim.attachHx711("GP11", "GP10");
  device.setRawValue(-1234);
  expect(await settle(scale.readRaw(), 410)).toEqual(ok(-1234));
  expect(await settle(scale.tare(2), 220)).toEqual(ok(undefined));
  device.setRawValue(-1000);
  expect(await settle(scale.read(), 110)).toEqual(ok(234));
  await sim.dispose();
});

test("A detached HX711 lets go of DOUT, also when its conversion ends later", async () => {
  const { sim, scale, settle, isReady } = wireScale();
  const { device, detach } = sim.attachHx711("GP11", "GP10");
  await sim.advance(401);
  expect(isReady()).toBe(true);
  detach();
  expect(isReady()).toBe(false);
  expect(await settle(scale.readRaw(), 500)).toEqual(err("timeout"));
  sim.attachHx711("GP11", "GP10", device).detach();
  await sim.advance(1000);
  expect(isReady()).toBe(false);
  await sim.dispose();
});

test("Another HX711 on the same DOUT replaces the first one", async () => {
  const { sim, scale, settle, isReady } = wireScale();
  const first = sim.attachHx711("GP11", "GP10");
  first.device.setRawValue(1);
  await sim.advance(200);
  const { device } = sim.attachHx711("GP11", "GP10", new VirtualHX711());
  device.setRawValue(-2);
  await sim.advance(300);
  expect(isReady()).toBe(false);
  first.detach();
  expect(await settle(scale.readRaw(), 110)).toEqual(ok(-2));
  await sim.dispose();
});

test("An HX711 attached while SCK is high sleeps until it falls", async () => {
  const { board, sim, sck, isReady } = wireScale();
  board.hal.gpio.write(sck, true);
  sim.attachHx711("GP11", "GP10");
  await sim.advance(1000);
  expect(isReady()).toBe(false);
  board.hal.gpio.write(sck, false);
  await sim.advance(401);
  expect(isReady()).toBe(true);
  await sim.dispose();
});

test("An HX711 no longer reacts to SCK after dispose", async () => {
  const { board, sim, sck, isReady } = wireScale();
  sim.attachHx711("GP11", "GP10").device.setRawValue(-1);
  await sim.advance(401);
  await sim.dispose();
  board.hal.gpio.write(sck, true);
  expect(isReady()).toBe(true);
});

function wireRadar() {
  const base = setup();
  const { board, sim } = base;
  const radar = new LD2410C(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1") });
  radar.attachHal(board.hal);
  return { ...base, radar };
}

test("An attached LD2410C streams its target until it is detached", async () => {
  const { sim, radar, settle, isWaiting } = wireRadar();
  const { device, detach } = sim.attachLd2410c(0);
  device.setTarget({ targetState: 1, movingDistanceCm: 300 });
  expect(await settle(radar.read(), 101)).toMatchObject({ value: { movingDistanceCm: 300 } });
  device.setTarget({ movingDistanceCm: 150 });
  expect(await settle(radar.read(), 100)).toMatchObject({ value: { movingDistanceCm: 150 } });
  detach();
  const pending = radar.read();
  await sim.advance(1000);
  expect(await isWaiting(pending)).toBe(true);
  sim.attachLd2410c(0, device);
  expect(await settle(pending, 101)).toMatchObject({ value: { movingDistanceCm: 150 } });
  await sim.dispose();
});

test("Another LD2410C on the same UART replaces the first one", async () => {
  const { board, sim } = wireRadar();
  sim.attachLd2410c(0);
  const { device } = sim.attachLd2410c(0, new VirtualLD2410C({ engineering: true }));
  await sim.advance(101);
  const into = new Uint8Array(128);
  const received = await board.hal.uart.read(board.uart0, into);
  expect(received).toEqual(ok(45));
  expect([...into.subarray(0, 45)]).toEqual([...device.frame()]);
  await sim.dispose();
});

test("An LD2410C needs a UART of the board and sends nothing after dispose", async () => {
  const { sim, radar, isWaiting } = wireRadar();
  expect(() => sim.attachLd2410c(7)).toThrow("pico has no uart7");
  sim.attachLd2410c(0);
  const pending = radar.read();
  await sim.dispose();
  await sim.advance(1000);
  expect(await isWaiting(pending)).toBe(true);
});
