import { expect, test } from "bun:test";

import { type Hal, type Pin, type Result, err, hz, ms, ok } from "@0xp/panio/hal";
import { type VirtualI2cDevice, type VirtualSpiDevice, createSimBoard } from "@0xp/panio/hal-sim";

import { VirtualAT24C32 } from "../../packages/hal-sim/src/devices/at24c32.ts";
import { VirtualBM8563 } from "../../packages/hal-sim/src/devices/bm8563.ts";
import { VirtualDS1307 } from "../../packages/hal-sim/src/devices/ds1307.ts";
import { VirtualMAX7219 } from "../../packages/hal-sim/src/devices/max7219.ts";
import { VirtualMLX90393 } from "../../packages/hal-sim/src/devices/mlx90393.ts";
import { VirtualMMC5603 } from "../../packages/hal-sim/src/devices/mmc5603.ts";
import { VirtualST7735S } from "../../packages/hal-sim/src/devices/st7735s.ts";
import { VirtualXPT2046 } from "../../packages/hal-sim/src/devices/xpt2046.ts";
import { AT24C32 } from "../../packages/std/src/drivers/at24c32.ts";
import { BM8563 } from "../../packages/std/src/drivers/bm8563.ts";
import { DS1307 } from "../../packages/std/src/drivers/ds1307.ts";
import { MAX7219 } from "../../packages/std/src/drivers/max7219.ts";
import { MLX90393 } from "../../packages/std/src/drivers/mlx90393.ts";
import { MMC5603 } from "../../packages/std/src/drivers/mmc5603.ts";
import { ST7735S } from "../../packages/std/src/drivers/st7735s.ts";
import { XPT2046 } from "../../packages/std/src/drivers/xpt2046.ts";
import { ShiftIn, ShiftOut } from "../../packages/std/src/shift.ts";
import type { HalDevice } from "../../packages/std/src/types.ts";
import { MockHal } from "./mock-hal.ts";

type I2cModel = Omit<VirtualI2cDevice, "connect" | "state">;

/** A simulated Pico that records what goes over its buses. */
function setup() {
  const { board, sim } = createSimBoard("pico");
  const { i2c, spi, clock } = board.hal;
  const wire: number[][] = [];
  const clocks: number[] = [];
  const log = (data: Uint8Array) => void wire.push([...data]);
  const hal: Hal = {
    ...board.hal,
    i2c: {
      ...i2c,
      write: async (bus, address, data) => {
        log(data);
        return i2c.write(bus, address, data);
      },
      writeRead: async (bus, address, data, into) => {
        log(data);
        return i2c.writeRead(bus, address, data, into);
      },
    },
    spi: {
      configure: (bus, config) => {
        clocks.push(config.frequency.hz);
        spi.configure(bus, config);
      },
      write: async (bus, data) => {
        log(data);
        return spi.write(bus, data);
      },
      transfer: async (bus, data, into) => {
        log(data);
        return spi.transfer(bus, data, into);
      },
    },
  };
  const sent = () => wire.splice(0);
  const settle = async <T>(work: Promise<T>): Promise<T> => {
    await sim.advance(1000);
    return work;
  };
  return { board, sim, hal, clock, clocks, sent, settle };
}

type Setup = ReturnType<typeof setup>;

function i2cWiring({ sim }: Setup) {
  return { sda: sim.pin("GP4"), scl: sim.pin("GP5") };
}

function spiWiring({ sim }: Setup) {
  return { sck: sim.pin("GP18"), mosi: sim.pin("GP19") };
}

/** `PeripheralState` has no members for these models until they are wired into the simulator. */
function attachModel({ sim, hal }: Setup, model: I2cModel, device: HalDevice): void {
  sim.attachI2c(0, model as unknown as VirtualI2cDevice);
  device.attachHal(hal);
}

function attachSpi(context: Setup, model: VirtualSpiDevice, cs: Pin, device: HalDevice): void {
  context.sim.attachSpi(0, model, cs.id);
  device.attachHal(context.hal);
}

function range(length: number, first = 0): number[] {
  return Array.from({ length }, (_, index) => (first + index) & 0xff);
}

test("ST7735S shows its canvas at the offset of a green tab", async () => {
  const context = setup();
  const { board, sim, settle, sent, clocks } = context;
  const [cs, dc] = [sim.pin("GP17"), sim.pin("GP20")];
  const options = { ...spiWiring(context), cs, dc, rst: sim.pin("GP21"), xOffset: 2, yOffset: 1 };
  const lcd = new ST7735S(board.spi0, options);
  const model = new VirtualST7735S({ dcPinId: dc.id });
  attachSpi(context, model, cs, lcd);
  expect([lcd.canvas.width, lcd.canvas.height]).toEqual([128, 160]);
  expect(await settle(lcd.init())).toEqual(ok(undefined));
  const commands = sent();
  expect(commands.slice(0, 3)).toEqual([[0x01], [0x11], [0xb1]]);
  expect(commands[commands.findIndex(([code]) => code === 0x36) + 1]).toEqual([0xc0]);
  expect(model.snapshot()).toMatchObject({ kind: "st7735s", width: 128, displayOn: true });
  lcd.canvas.pixel(127, 159, 0xf8_1f);
  expect(await settle(lcd.flush())).toEqual(ok(undefined));
  const [columns, first, rows, second, start, ...chunks] = sent();
  expect([columns, first]).toEqual([[0x2a], [0, 2, 0, 129]]);
  expect([rows, second, start]).toEqual([[0x2b], [0, 1, 0, 160], [0x2c]]);
  expect(chunks.map(({ length }) => length)).toEqual(range(10).map(() => 16 * 128 * 2));
  expect(model.frame().pixels).toEqual(lcd.canvas.raw());
  expect([...model.frame().pixels.subarray(-2)]).toEqual([0xf8, 0x1f]);
  expect(new Set(clocks)).toEqual(new Set([15_000_000]));
});

test("ST7735S swaps red and blue with bgr and takes a smaller canvas", async () => {
  const context = setup();
  const { board, sim, settle, sent } = context;
  const [cs, dc] = [sim.pin("GP17"), sim.pin("GP20")];
  const options = { ...spiWiring(context), cs, dc, bgr: true, width: 80, height: 20 } as const;
  const lcd = new ST7735S(board.spi0, options);
  const model = new VirtualST7735S({ dcPinId: dc.id });
  attachSpi(context, model, cs, lcd);
  await settle(lcd.init());
  const commands = sent();
  expect(commands[commands.findIndex(([code]) => code === 0x36) + 1]).toEqual([0xc8]);
  await settle(lcd.flush());
  expect(sent().map(({ length }) => length)).toEqual([1, 4, 1, 4, 1, 80 * 16 * 2, 80 * 4 * 2]);
  expect([model.width, model.height]).toEqual([80, 20]);
});

test("ST7735S bounds the entire address window to 132 by 162 pixels", () => {
  const context = setup();
  const { board, sim } = context;
  const options = { ...spiWiring(context), dc: sim.pin("GP20"), xOffset: 4, yOffset: 2 };
  expect(() => new ST7735S(board.spi0, options)).not.toThrow();
  const invalid = [
    { width: 0 },
    { height: 0 },
    { xOffset: -1 },
    { yOffset: -1 },
    { width: 129 },
    { height: 161 },
    { xOffset: 5 },
    { yOffset: 3 },
    { xOffset: 0.5 },
  ];
  for (const change of invalid) {
    expect(() => new ST7735S(board.spi0, { ...options, ...change })).toThrow(RangeError);
  }
});

test("MAX7219 shows its buffer on every module of the chain", async () => {
  const context = setup();
  const { board, sim, settle, sent } = context;
  const cs = sim.pin("GP22");
  const leds = new MAX7219(board.spi0, { ...spiWiring(context), cs, cascaded: 2 });
  const model = new VirtualMAX7219({ cascaded: 2 });
  attachSpi(context, model, cs, leds);
  expect(await settle(leds.init())).toEqual(ok(undefined));
  const registers = sent();
  expect(registers).toHaveLength(13);
  expect(registers.slice(0, 5)).toEqual([
    [0x0f, 0, 0x0f, 0],
    [0x0b, 7, 0x0b, 7],
    [0x09, 0, 0x09, 0],
    [0x0a, 4, 0x0a, 4],
    [0x01, 0, 0x01, 0],
  ]);
  expect(registers.at(-1)).toEqual([0x0c, 1, 0x0c, 1]);
  leds.setPixel(0, 0, true);
  leds.setPixel(15, 2, true);
  leds.setRow(1, 7, 0xa5);
  leds.setPixel(8, 7, false);
  for (const [x, y] of [
    [16, 0],
    [-1, 0],
    [0, 8],
  ] as const) {
    leds.setPixel(x, y, true);
  }
  leds.setRow(2, 0, 0xff);
  leds.setRow(1, -1, 0xff);
  leds.setRow(0, 8, 0xff);
  expect(await settle(leds.flush())).toEqual(ok(undefined));
  expect(sent()[0]).toEqual([0x01, 0, 0x01, 0x80]);
  expect(model.snapshot().modules).toEqual([
    { rows: [0x80, 0, 0, 0, 0, 0, 0, 0], intensity: 4, shutdown: false },
    { rows: [0, 0, 0x01, 0, 0, 0, 0, 0x25], intensity: 4, shutdown: false },
  ]);
  const { pixels, ...frame } = model.frame();
  expect(frame).toMatchObject({ width: 16, height: 8, displayOn: true });
  expect([...pixels]).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x80, 0, 0, 0x80, 0, 0x84]);
});

test("MAX7219 dims, shuts down and clears", async () => {
  const context = setup();
  const { board, sim, settle } = context;
  const cs = sim.pin("GP22");
  const leds = new MAX7219(board.spi0, { ...spiWiring(context), cs, intensity: 0 });
  const model = new VirtualMAX7219();
  attachSpi(context, model, cs, leds);
  await settle(leds.init());
  leds.setRow(0, 3, 0xff);
  await settle(Promise.all([leds.flush(), leds.setIntensity(99), leds.setShutdown(true)]));
  const lit = [0, 0, 0, 0xff, 0, 0, 0, 0];
  expect(model.snapshot().modules).toEqual([{ rows: lit, intensity: 15, shutdown: true }]);
  expect(model.frame().displayOn).toBe(false);
  await settle(leds.setShutdown(false));
  leds.clear();
  await settle(leds.flush());
  expect(model.snapshot().modules).toEqual([
    { rows: range(8).map(() => 0), intensity: 15, shutdown: false },
  ]);
  expect(() => new MAX7219(board.spi0, { ...spiWiring(context), cs, cascaded: 9 })).toThrow(
    RangeError,
  );
});

test("MAX7219 sends each queued intensity and shutdown value in order", async () => {
  const context = setup();
  const { board, sim, settle, sent } = context;
  const cs = sim.pin("GP22");
  const leds = new MAX7219(board.spi0, { ...spiWiring(context), cs });
  attachSpi(context, new VirtualMAX7219(), cs, leds);
  await settle(
    Promise.all([
      leds.setIntensity(2),
      leds.setIntensity(9),
      leds.setShutdown(true),
      leds.setShutdown(false),
    ]),
  );
  expect(sent()).toEqual([
    [0x0a, 2],
    [0x0a, 9],
    [0x0c, 0],
    [0x0c, 1],
  ]);
});

test("MAX7219 publishes single-row changes and blanks only the sleeping module", () => {
  const { sim } = setup();
  const model = new VirtualMAX7219({ cascaded: 2 });
  sim.attachSpi(0, model);
  model.transfer(Uint8Array.of(0x0c, 1, 0x0c, 1));
  const frames: number[][] = [];
  sim.subscribe((event) => {
    if (event.type === "display_frame") {
      frames.push([...event.pixels]);
    }
  });
  model.transfer(Uint8Array.of(1, 0xff, 1, 0xff));
  model.transfer(Uint8Array.of(0x0c, 0, 0, 0));
  model.transfer(Uint8Array.of(0x0f, 1, 0, 0));
  const lit = Array(8).fill(1);
  expect(frames).toEqual([
    [...lit, ...lit],
    [...lit, ...Array(8).fill(0)],
    [...lit, ...Array(8).fill(0xff)],
  ]);
});

function touchPanel() {
  const context = setup();
  const { board, sim } = context;
  const [cs, irq] = [sim.pin("GP9"), sim.pin("GP15")];
  const wiring = { ...spiWiring(context), miso: sim.pin("GP16"), cs, irq };
  const panel = new XPT2046(board.spi0, wiring);
  const model = new VirtualXPT2046({ setIrq: (high) => sim.setPin(irq, high) });
  attachSpi(context, model, cs, panel);
  return { ...context, model, panel, irq };
}

test("XPT2046 handles write-only conversions and drives PENIRQ with PD0 alone", async () => {
  const { model, board, hal, irq } = touchPanel();
  model.setTouch(100, 200, 1000);
  await hal.spi.write(board.spi0, Uint8Array.of(0x91, 0, 0));
  expect(hal.gpio.read(irq)).toBe(true);
  await hal.spi.write(board.spi0, Uint8Array.of(0x92, 0, 0));
  expect(hal.gpio.read(irq)).toBe(false);
  const high = new Uint8Array(2);
  await hal.spi.transfer(board.spi0, Uint8Array.of(0x90, 0, 0), high);
  expect([...high]).toEqual([0, 200 >> 5]);
});

test("XPT2046 reads touches above the threshold and leaves the bus alone without one", async () => {
  const { model, panel, settle, sent, clocks } = touchPanel();
  const released = { touched: false, rawX: 0, rawY: 0, pressure: 0 };
  expect(await settle(panel.read())).toEqual(ok(released));
  expect(sent()).toEqual(
    [0xb1, 0xc1, 0xd0, 0xd0, 0xd0, 0x90, 0x90, 0x90].map((command) => [command, 0, 0]),
  );
  expect(await settle(panel.read())).toEqual(ok(released));
  expect(sent()).toBeEmpty();
  model.setTouch(1234, 4095, 400);
  const touch = { touched: true, rawX: 1234, rawY: 4095, pressure: 400 };
  expect(await settle(panel.read())).toEqual(ok(touch));
  model.setTouch(1234, 4095, 399);
  expect(await settle(panel.read())).toEqual(ok({ ...released, pressure: 399 }));
  model.release();
  expect(await settle(panel.read())).toEqual(ok(released));
  expect(new Set(clocks)).toEqual(new Set([2_000_000]));
});

test("XPT2046 takes the median and recovers from a read that left PENIRQ off", async () => {
  const context = touchPanel();
  const { model, panel, settle, hal, sim } = context;
  model.setTouch(100, 200, 1000);
  let transfers = 0;
  let fault = 0;
  panel.attachHal({
    ...hal,
    spi: {
      ...hal.spi,
      transfer: async (bus, data, into) => {
        transfers += 1;
        if (transfers === fault) {
          return err("overrun");
        }
        const result = await hal.spi.transfer(bus, data, into);
        if (transfers % 8 === 3) {
          into.fill(0xff);
        }
        return result;
      },
    },
  });
  const touch = ok({ touched: true, rawX: 100, rawY: 200, pressure: 1000 });
  expect(await settle(panel.read())).toEqual(touch);
  fault = transfers + 2;
  expect(await settle(panel.read())).toEqual(err("overrun"));
  expect(sim.snapshot().pins.find(({ name }) => name === "GP15")?.level).toBe(true);
  transfers = 0;
  fault = 0;
  expect(await settle(panel.read())).toEqual(touch);
});

test("ST7735S, MAX7219 and XPT2046 take turns on one bus with their own settings", async () => {
  const context = setup();
  const { board, sim, settle } = context;
  const wiring = spiWiring(context);
  const [lcdCs, ledCs, touchCs, dc] = ["GP17", "GP22", "GP9", "GP20"].map((name) => sim.pin(name));
  if (!lcdCs || !ledCs || !touchCs || !dc) {
    throw new Error("missing pins");
  }
  const lcd = new ST7735S(board.spi0, { ...wiring, cs: lcdCs, dc });
  const leds = new MAX7219(board.spi0, { ...wiring, cs: ledCs });
  const panel = new XPT2046(board.spi0, { ...wiring, miso: sim.pin("GP16"), cs: touchCs });
  const models = {
    lcd: new VirtualST7735S({ dcPinId: dc.id }),
    leds: new VirtualMAX7219(),
    panel: new VirtualXPT2046(),
  };
  attachSpi(context, models.lcd, lcdCs, lcd);
  attachSpi(context, models.leds, ledCs, leds);
  attachSpi(context, models.panel, touchCs, panel);
  models.panel.setTouch(1, 2, 500);
  lcd.canvas.clear(0x12_34);
  leds.setRow(0, 0, 0x3c);
  const work = Promise.all([lcd.init(), leds.init(), panel.read(), lcd.flush()]);
  const [, , touch] = await settle(work);
  expect(touch).toMatchObject({ ok: true, value: { touched: true, rawX: 1, rawY: 2 } });
  expect(models.lcd.frame().pixels).toEqual(lcd.canvas.raw());
  expect(models.leds.snapshot().modules[0]?.rows[0]).toBe(0x3c);
});

const EVENING = { year: 2024, month: 2, day: 29, hours: 23, minutes: 59, seconds: 58 };

test("DS1307 starts its halted clock with nine bytes and never reads past the time", async () => {
  const context = setup();
  const { board, sim, settle, sent } = context;
  const rtc = new DS1307(board.i2c0, i2cWiring(context));
  const model = new VirtualDS1307();
  attachModel(context, model, rtc);
  const powerUp = { year: 2000, month: 1, day: 1, hours: 0, minutes: 0, seconds: 0 };
  expect(await settle(rtc.read())).toEqual(ok({ ...powerUp, halted: true }));
  expect(sent()).toEqual([[0x00]]);
  const setting = rtc.set(EVENING);
  await sim.advance(3000);
  expect(await setting).toEqual(ok(undefined));
  expect(sent()).toEqual([[0x00, 0x58, 0x59, 0x23, 0x05, 0x29, 0x02, 0x24, 0x00]]);
  const march = { year: 2024, month: 3, day: 1, hours: 0, minutes: 0, seconds: 1 };
  const reading = rtc.read();
  await sim.advance(0);
  expect(await reading).toEqual(ok({ ...march, halted: false }));
  expect(model.state()).toEqual({ kind: "ds1307", ...march, halted: false });
  model.setHalted(true);
  expect(await settle(rtc.read())).toEqual(ok({ ...march, halted: true }));
  expect(sim.snapshot().peripherals).toMatchObject([{ deviceId: "i2c0:0x68", halted: true }]);
});

test("DS1307 reads 12-hour clocks and refuses dates that do not exist", async () => {
  const context = setup();
  const { board, settle, sent } = context;
  const rtc = new DS1307(board.i2c0, i2cWiring(context));
  const model = new VirtualDS1307({ time: EVENING });
  attachModel(context, model, rtc);
  model.write(Uint8Array.of(2, 0x72));
  expect(await settle(rtc.read())).toMatchObject({ value: { hours: 12, minutes: 59 } });
  sent();
  const changes = [{ year: 2100 }, { year: 1999 }, { year: 2023 }, { month: 13 }, { day: 0 }];
  for (const change of [...changes, { hours: 24 }, { minutes: 60 }, { seconds: 1.5 }]) {
    expect(await rtc.set({ ...EVENING, ...change })).toEqual(err("invalid_time"));
  }
  expect(sent()).toBeEmpty();
});

test("DS1307 keeps 56 bytes of RAM apart from the time", async () => {
  const context = setup();
  const { board, settle, sent } = context;
  const rtc = new DS1307(board.i2c0, i2cWiring(context));
  const model = new VirtualDS1307();
  attachModel(context, model, rtc);
  const data = range(20, 1);
  expect(await settle(rtc.writeRam(36, data))).toEqual(ok(undefined));
  expect(sent()).toEqual([[0x08 + 36, ...data]]);
  const into = range(20).map(() => 0);
  expect(await settle(rtc.readRam(36, into))).toEqual(ok(undefined));
  expect(into).toEqual(data);
  expect(model.snapshot().ram).toEqual(Uint8Array.of(...range(36).map(() => 0), ...data));
  expect(model.state()).toMatchObject({ year: 2000, seconds: 0, halted: true });
  sent();
  expect(await rtc.readRam(37, into)).toEqual(err("invalid_address"));
  expect(await rtc.writeRam(-1, data)).toEqual(err("invalid_address"));
  expect(await rtc.writeRam(56, [])).toEqual(ok(undefined));
  expect(sent()).toBeEmpty();
});

test("BM8563 keeps time in both centuries and reports a lost supply", async () => {
  const context = setup();
  const { board, settle, sent } = context;
  const rtc = new BM8563(board.i2c0, i2cWiring(context));
  const model = new VirtualBM8563();
  attachModel(context, model, rtc);
  expect(await settle(rtc.init())).toEqual(ok(undefined));
  expect(sent()).toEqual([[0, 0, 0]]);
  expect(await settle(rtc.read())).toMatchObject({ value: { year: 2000, voltageLow: true } });
  expect(sent()).toEqual([[0x02]]);
  const sunday = { year: 2026, month: 12, day: 27, hour: 13, minute: 45, second: 9 };
  expect(await settle(rtc.set(sunday))).toEqual(ok(undefined));
  expect(sent()).toEqual([[0x02, 0x09, 0x45, 0x13, 0x27, 0x00, 0x12, 0x26]]);
  const reading = { ...sunday, second: 10, dayOfWeek: 0, voltageLow: false };
  expect(await settle(rtc.read())).toEqual(ok(reading));
  model.setVoltageLow(true);
  expect(await settle(rtc.read())).toMatchObject({ value: { second: 11, voltageLow: true } });
  sent();
  await settle(rtc.set({ ...sunday, year: 1999, month: 12, day: 31 }));
  expect(sent()).toEqual([[0x02, 0x09, 0x45, 0x13, 0x31, 0x05, 0x92, 0x99]]);
  expect(await settle(rtc.read())).toMatchObject({ value: { year: 1999, dayOfWeek: 5 } });
  expect(await rtc.set({ ...sunday, year: 2100 })).toEqual(err("invalid_time"));
  expect(await rtc.set({ ...sunday, year: 1900, month: 2, day: 29 })).toEqual(err("invalid_time"));
  model.write(Uint8Array.of(0, 0x20));
  const { seconds } = model.state();
  await settle(Promise.resolve());
  expect(model.state().seconds).toBe(seconds);
});

test("AT24C32 splits writes at pages and reads across them", async () => {
  const context = setup();
  const { board, settle, sent } = context;
  const rom = new AT24C32(board.i2c0, i2cWiring(context));
  const model = new VirtualAT24C32();
  attachModel(context, model, rom);
  const data = range(100, 1);
  const into = range(100).map(() => 0);
  const work = Promise.all([rom.write(0x01_1e, data), rom.read(0x01_1e, into)]);
  data.fill(0);
  expect(await settle(work)).toEqual([ok(undefined), ok(undefined)]);
  expect(into).toEqual(range(100, 1));
  const { memory } = model.snapshot();
  expect([...memory.subarray(0x01_1d, 0x01_20)]).toEqual([0xff, 1, 2]);
  expect(memory[0x01_1e + 100]).toBe(0xff);
  const transfers = sent();
  expect(transfers.map(({ length }) => length)).toEqual([
    ...[4, 2, 34, 2, 34, 2, 34, 2, 4, 2],
    ...[2, 2, 2, 2],
  ]);
  expect(transfers[2]?.slice(0, 3)).toEqual([0x01, 0x20, 3]);
});

test("AT24C32 stays inside its memory and its buffer", async () => {
  const context = setup();
  const { board, settle, sent } = context;
  const wiring = i2cWiring(context);
  const rom = new AT24C32(board.i2c0, { ...wiring, bufferSize: 8 });
  const model = new VirtualAT24C32();
  attachModel(context, model, rom);
  expect(await settle(rom.writeByte(4095, 0x5a))).toEqual(ok(undefined));
  expect(await settle(rom.readByte(4095))).toEqual(ok(0x5a));
  expect(sent()[0]).toEqual([0x0f, 0xff, 0x5a]);
  const outside: Result<unknown, string>[] = await Promise.all([
    rom.readByte(4096),
    rom.writeByte(-1, 0),
    rom.read(4095, [0, 0]),
    rom.write(4090, range(7)),
  ]);
  expect(outside).toEqual(outside.map(() => err("invalid_address")));
  expect(await rom.write(4096, [])).toEqual(ok(undefined));
  expect(sent()).toBeEmpty();
  model.load(0, range(20));
  const into = range(20).map(() => 0);
  await settle(rom.read(0, into));
  expect(into).toEqual(range(20));
  expect(sent()).toEqual([
    [0, 0],
    [0, 8],
    [0, 16],
  ]);
  expect(() => new AT24C32(board.i2c0, { ...wiring, bufferSize: 0 })).toThrow(RangeError);
});

test("AT24C32 waits for chips that take longer than 5 ms to write", async () => {
  const context = setup();
  const { board, sim, clock, settle } = context;
  const rom = new AT24C32(board.i2c0, i2cWiring(context));
  let busyUntilMs = 0;
  let writeMs = 10;
  const write = async (data: Uint8Array): Promise<Result<void, "nack">> => {
    if (clock.nowMs() < busyUntilMs) {
      return err("nack");
    }
    busyUntilMs = data.length > 2 ? clock.nowMs() + writeMs : 0;
    return ok(undefined);
  };
  rom.attachHal({
    ...board.hal,
    i2c: { ...board.hal.i2c, write: async (_, __, data) => write(data) },
  });
  let isDone = false;
  const work = rom.write(0, range(64)).finally(() => {
    isDone = true;
  });
  await sim.advance(19);
  expect(isDone).toBe(false);
  await sim.advance(1);
  expect(await work).toEqual(ok(undefined));
  writeMs = 500;
  expect(await settle(rom.writeByte(0, 1))).toEqual(err("nack"));
});

test("MMC5603 measures in microtesla and prepares the sensor once", async () => {
  const context = setup();
  const { board, settle, sent } = context;
  const compass = new MMC5603(board.i2c0, i2cWiring(context));
  const model = new VirtualMMC5603();
  attachModel(context, model, compass);
  model.setField(51.2, -51.2, 0.006_25);
  expect(await settle(compass.read())).toEqual(ok({ xUt: 51.2, yUt: -51.2, zUt: 0.006_25 }));
  expect(sent()).toEqual([[0x39], [0x1b, 0x08], [0x1b, 0x01], [0x18], [0x00]]);
  model.setField(3000, -3000, 1e9);
  const { xUt, yUt, zUt } = value(await settle(compass.read()));
  expect([xUt, yUt]).toEqual([3000, -3000]);
  expect(zUt).toBeCloseTo(3276.79, 2);
  expect(sent()).toEqual([[0x1b, 0x01], [0x18], [0x00]]);
  expect(() => model.setField(Number.NaN, 0, 0)).toThrow(RangeError);
  expect(model.state()).toMatchObject({ kind: "mmc5603", xUt: 3000 });
});

function value<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(String(result.error));
  }
  return result.value;
}

function reply(model: I2cModel, length: number, ...command: number[]): number[] {
  const data = new Uint8Array(length);
  model.write(Uint8Array.from(command));
  model.read(data);
  return [...data];
}

test("MMC5603 keeps Meas_M_Done set until magnetic data is read", async () => {
  const context = setup();
  const model = new VirtualMMC5603();
  attachModel(context, model, new MMC5603(context.board.i2c0, i2cWiring(context)));
  model.write(Uint8Array.of(0x1b, 1));
  await context.sim.advance(7);
  expect(reply(model, 1, 0x18)).toEqual([0x40]);
  expect(reply(model, 1, 0x18)).toEqual([0x40]);
  reply(model, 1, 8);
  expect(reply(model, 1, 0x18)).toEqual([0]);
});

test("MMC5603 rejects other chips and gives up on a measurement that never ends", async () => {
  const mock = new MockHal();
  const compass = new MMC5603(createSimBoard("pico").board.i2c0, i2cWiring(setup()));
  compass.attachHal(mock.hal);
  expect(await compass.read()).toEqual(err("wrong_chip_id"));
  mock.i2cRegisters[0x39] = 0x10;
  const stuck = compass.read();
  await mock.advance(100);
  expect(await stuck).toEqual(err("timeout"));
  mock.i2cFault = "nack";
  expect(await compass.read()).toEqual(err("nack"));
});

function hallSensor() {
  const context = setup();
  const hall = new MLX90393(context.board.i2c0, i2cWiring(context));
  const model = new VirtualMLX90393();
  attachModel(context, model, hall);
  return { ...context, hall, model };
}

test("MLX90393 sets gain, hall spinning, temperature compensation and filtering before measuring", async () => {
  const { model, hall, settle, sent } = hallSensor();
  model.setField(150, -150, -24.2, 30);
  const reading = value(await settle(hall.read()));
  expect(reading).toMatchObject({ xUt: 150, yUt: -150 });
  expect(reading.zUt).toBeCloseTo(-24.2, 3);
  expect(reading.tempC).toBeCloseTo(30, 1);
  expect(sent()).toEqual([
    [0x80],
    [0xf0],
    [0x60, 0x00, 0x7c, 0x00],
    [0x60, 0x00, 0x00, 0x04],
    [0x60, 0x00, 0x0a, 0x08],
    [0x3f],
    [0x4f],
  ]);
  model.setField(0, 0, 0);
  expect(value(await settle(hall.read()))).toMatchObject({ xUt: 0, yUt: 0, zUt: 0 });
  expect(sent()).toEqual([[0x3f], [0x4f]]);
  expect(model.state().tempC).toBe(30);
});

test.each([0x80, 0x60, 0x3f, 0x4f])(
  "MLX90393 stops on an error status from command %i",
  async (command) => {
    const { hall, hal, settle, sent } = hallSensor();
    hall.attachHal({
      ...hal,
      i2c: {
        ...hal.i2c,
        writeRead: async (bus, address, data, into) => {
          expect(into.length).toBe(data[0] === 0x4f ? 9 : 1);
          const result = await hal.i2c.writeRead(bus, address, data, into);
          if (data[0] === command) {
            into[0] = 0x10;
          }
          return result;
        },
      },
    });
    expect(await settle(hall.read())).toEqual(err("sensor_error"));
    expect(sent().at(-1)?.[0]).toBe(command);
  },
);

test("MLX90393 resets the chip again after it lost its settings", async () => {
  const { model, hall, sim, settle, sent } = hallSensor();
  expect(await settle(hall.read())).toMatchObject({ ok: true });
  model.write(Uint8Array.of(0xf0));
  await sim.advance(3);
  sent();
  expect(await settle(hall.read())).toEqual(err("sensor_error"));
  expect(sent()).toEqual([[0x3f]]);
  expect(await settle(hall.read())).toMatchObject({ ok: true });
  expect(sent()[0]).toEqual([0x80]);
});

test("The MLX90393 model skips the words that a command does not select", async () => {
  const { model, sim } = hallSensor();
  model.setField(150, 0, 0);
  expect(reply(model, 2, 0x3e)).toEqual([0x14, 0xff]);
  expect(reply(model, 1, 0x60, 0x00, 0x0a, 0x08)).toEqual([0]);
  expect(reply(model, 3, 0x50, 0x08)).toEqual([0, 0x00, 0x0a]);
  expect(reply(model, 1, 0x3e)).toEqual([0x20]);
  expect(reply(model, 1, 0x4e)).toEqual([0x30]);
  await sim.advance(6);
  expect(reply(model, 9, 0x4e)).toEqual([2, 0x03, 0xe8, 0, 0, 0, 0, 0xff, 0xff]);
});

test("MLX90393 exit cancels the previous conversion even when another starts", async () => {
  const { model, sim } = hallSensor();
  model.write(Uint8Array.of(0x60, 0, 0x0a, 0x08));
  model.write(Uint8Array.of(0x32));
  await sim.advance(3);
  expect(reply(model, 1, 0x80)).toEqual([0]);
  expect(reply(model, 1, 0x32)).toEqual([0x20]);
  await sim.advance(3);
  expect(reply(model, 1, 0x42)).toEqual([0x30]);
  model.setField(150, 0, 0);
  await sim.advance(3);
  expect(reply(model, 3, 0x42)).toEqual([0, 0x03, 0xe8]);
});

interface Reader extends HalDevice {
  readonly detachHal: () => void;
  readonly read: () => Promise<Result<object, string>>;
}

function delayLastTransfer(hal: Hal): Hal {
  let samples = 0;
  return {
    ...hal,
    i2c: {
      ...hal.i2c,
      writeRead: async (bus, address, data, into) => {
        const result = await hal.i2c.writeRead(bus, address, data, into);
        if (into.length === 9) {
          await hal.clock.sleep(ms(100));
        }
        return result;
      },
    },
    spi: {
      ...hal.spi,
      transfer: async (bus, data, into) => {
        const result = await hal.spi.transfer(bus, data, into);
        samples += 1;
        if (samples === 8) {
          await hal.clock.sleep(ms(100));
        }
        return result;
      },
    },
  };
}

async function reattachDuringRead(context: Setup, device: Reader, error: string) {
  const { hal, sim, settle, sent } = context;
  device.attachHal(delayLastTransfer(hal));
  const stale = device.read();
  await sim.advance(20);
  device.detachHal();
  device.attachHal(hal);
  expect(await settle(device.read())).toMatchObject({ ok: true });
  expect(await stale).toEqual(err(error));
  sent();
  expect(await settle(device.read())).toMatchObject({ ok: true });
  return sent();
}

test("A detached XPT2046 read cannot disable the next session's PENIRQ", async () => {
  const context = touchPanel();
  expect(await reattachDuringRead(context, context.panel, "timeout")).toBeEmpty();
});

test("A detached MMC5603 read cannot invalidate the next session's preparation", async () => {
  const context = setup();
  const compass = new MMC5603(context.board.i2c0, i2cWiring(context));
  attachModel(context, new VirtualMMC5603(), compass);
  expect(await reattachDuringRead(context, compass, "bus_error")).toEqual([[0x1b, 1], [0x18], [0]]);
});

test("A detached MLX90393 read cannot invalidate the next session's configuration", async () => {
  const context = hallSensor();
  expect(await reattachDuringRead(context, context.hall, "bus_error")).toEqual([[0x3f], [0x4f]]);
});

const READERS: [string, (context: Setup) => Reader][] = [
  ["DS1307", (context) => new DS1307(context.board.i2c0, i2cWiring(context))],
  ["BM8563", (context) => new BM8563(context.board.i2c0, i2cWiring(context))],
  ["MMC5603", (context) => new MMC5603(context.board.i2c0, i2cWiring(context))],
  ["MLX90393", (context) => new MLX90393(context.board.i2c0, i2cWiring(context))],
];

test.each(READERS)("%s reports a missing chip and a missing HAL", async (_, create) => {
  const context = setup();
  const device = create(context);
  expect(await device.read()).toEqual(err("bus_error"));
  device.attachHal(context.hal);
  expect(await context.settle(device.read())).toEqual(err("nack"));
  const interrupted = device.read();
  device.detachHal();
  expect(await context.settle(interrupted)).toEqual(err("bus_error"));
});

/** Chains of two 74HC595 and two 74HC165 on the pins of a mock board. */
function shiftChains() {
  const { sim } = createSimBoard("pico");
  const [data, clock, latch, input, inputClock, load] = [2, 3, 4, 6, 7, 8].map((id) =>
    sim.pin(`GP${id}`),
  );
  if (!data || !clock || !latch || !input || !inputClock || !load) {
    throw new Error("missing pins");
  }
  const mock = new MockHal();
  const chain = { shift: 0, outputs: 0, latches: 0, inputs: 0, held: 0 };
  const { gpio } = mock.hal;
  const write: Hal["gpio"]["write"] = (pin, high) => {
    const rises = high && !gpio.read(pin);
    gpio.write(pin, high);
    if (pin.id === clock.id && rises) {
      chain.shift = ((chain.shift << 1) | Number(gpio.read(data))) & 0xff_ff;
    } else if (pin.id === latch.id && rises) {
      chain.outputs = chain.shift;
      chain.latches += 1;
    } else if (pin.id === load.id && !high) {
      chain.held = chain.inputs;
    } else if (pin.id === inputClock.id && rises) {
      chain.held = (chain.held << 1) & 0xff_ff;
    }
    gpio.write(input, chain.held >> 15 === 1);
  };
  const hal: Hal = { ...mock.hal, gpio: { ...gpio, write } };
  return { hal, mock, chain, pins: { data, clock, latch, input, inputClock, load } };
}

test("ShiftOut latches a whole chain at once, in either bit order or without a latch", () => {
  const { hal, mock, chain, pins } = shiftChains();
  const { data, clock, latch } = pins;
  const out = new ShiftOut(data, clock, { latch });
  out.writeByte(0xff);
  out.attachHal(hal);
  expect([mock.level(latch), mock.level(clock), chain.latches]).toEqual([false, false, 0]);
  out.writeByte(0xb1);
  expect(chain).toMatchObject({ outputs: 0xb1, latches: 1 });
  out.write([0x12, 0x34]);
  expect(chain).toMatchObject({ outputs: 0x12_34, latches: 2 });
  expect([mock.level(latch), mock.level(clock)]).toEqual([false, false]);
  const reversed = new ShiftOut(data, clock, { latch, bitOrder: "lsb" });
  reversed.attachHal(hal);
  reversed.write([0x12, 0x34]);
  expect(chain.outputs).toBe(0x48_2c);
  const latchless = new ShiftOut(data, clock);
  latchless.attachHal(hal);
  latchless.writeByte(0x01);
  expect(chain).toMatchObject({ outputs: 0x48_2c, latches: 3 });
  expect(chain.shift & 0xff).toBe(0x01);
});

test("ShiftIn samples each bit before the clock edge that replaces it", () => {
  const { hal, mock, chain, pins } = shiftChains();
  const { input, inputClock, load } = pins;
  const inputs = new ShiftIn(input, inputClock, load);
  expect(inputs.readByte()).toBe(0);
  inputs.attachHal(hal);
  expect([mock.level(load), mock.level(inputClock)]).toEqual([true, false]);
  chain.inputs = 0xb1_34;
  expect(inputs.readByte()).toBe(0xb1);
  chain.inputs = 0x81_c2;
  const bytes = [0, 0];
  inputs.read(bytes);
  expect(bytes).toEqual([0x81, 0xc2]);
  const reversed = new ShiftIn(input, inputClock, load, { bitOrder: "lsb" });
  reversed.attachHal(hal);
  reversed.read(bytes);
  expect(bytes).toEqual([0x81, 0x43]);
});

test("Default bus speeds stay within what the chips take", () => {
  const context = setup();
  const wiring = i2cWiring(context);
  const mock = new MockHal();
  const { i2c0 } = context.board;
  for (const Chip of [DS1307, AT24C32, BM8563, MMC5603, MLX90393]) {
    new Chip(i2c0, wiring).attachHal(mock.hal);
  }
  expect(mock.i2cConfigs.map(({ frequency }) => frequency)).toEqual(
    [100_000, 100_000, 400_000, 400_000, 400_000].map(hz),
  );
});
