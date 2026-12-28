import { expect, test } from "bun:test";
import { join } from "node:path";

import { type Hal, err, hz, ms, ok } from "@0xp/panio/hal";
import { type VirtualI2cDevice, createSimBoard } from "@0xp/panio/hal-sim";

import { VirtualFT6336U } from "../../packages/hal-sim/src/devices/ft6336u.ts";
import {
  VirtualADXL345,
  VirtualBMP085,
  VirtualITG3205,
  VirtualQMC5883L,
} from "../../packages/hal-sim/src/devices/gy85.ts";
import { VirtualILI9341 } from "../../packages/hal-sim/src/devices/ili9341.ts";
import { VirtualILI9486 } from "../../packages/hal-sim/src/devices/ili9486.ts";
import {
  VirtualMPU6500,
  VirtualMPU6886,
  VirtualMPU9250,
  VirtualMPU9255,
} from "../../packages/hal-sim/src/devices/mpu9xxx.ts";
import { VirtualRC522 } from "../../packages/hal-sim/src/devices/rc522.ts";
import { VirtualSSD1680 } from "../../packages/hal-sim/src/devices/ssd1680.ts";
import { FT6336U } from "../../packages/std/src/drivers/ft6336u.ts";
import { ADXL345, BMP085, ITG3205, QMC5883L } from "../../packages/std/src/drivers/gy85.ts";
import { ILI9341 } from "../../packages/std/src/drivers/ili9341.ts";
import { ILI9486 } from "../../packages/std/src/drivers/ili9486.ts";
import { MPU6500, MPU6886, MPU9250, MPU9255 } from "../../packages/std/src/drivers/mpu9xxx.ts";
import { RC522 } from "../../packages/std/src/drivers/rc522.ts";
import { SSD1680 } from "../../packages/std/src/drivers/ssd1680.ts";
import { MockHal, createBoard } from "./mock-hal.ts";

const DONE = ok(undefined);

function setup() {
  const { board, sim } = createSimBoard("pico");
  const { hal } = board;
  const i2c = { sda: sim.pin("GP4"), scl: sim.pin("GP5") };
  const spi = { sck: sim.pin("GP18"), mosi: sim.pin("GP19") };
  const panel = { ...spi, cs: sim.pin("GP17"), dc: sim.pin("GP20"), rst: sim.pin("GP21") };
  const after = async <T>(durationMs: number, result: Promise<T>): Promise<T> => {
    await sim.advance(durationMs);
    return result;
  };
  return { board, sim, hal, i2c, spi, panel, after };
}

/** Logs which pins an app reads and writes. */
function spyOnPins(hal: Hal) {
  const calls: string[] = [];
  const gpio: Hal["gpio"] = {
    ...hal.gpio,
    read: (pin) => {
      calls.push(`read ${pin.name}`);
      return hal.gpio.read(pin);
    },
    write: (pin, high) => {
      calls.push(`write ${pin.name} ${high}`);
      hal.gpio.write(pin, high);
    },
  };
  return { calls, hal: { ...hal, gpio } };
}

/* ---- Displays ---- */

interface WireCommand {
  readonly code: number;
  readonly data: number[];
}

/** Behind 16-bit shift registers, bytes come as the lower half of a word. */
function commandsOf(mock: MockHal, dcPinId: number, isWide: boolean): readonly WireCommand[] {
  const commands: WireCommand[] = [];
  for (const { data: sent, levels } of mock.spiWrites) {
    const data = isWide ? sent.filter((_, index) => index % 2 === 1) : sent;
    expect(sent.length).toBe(isWide ? 2 * data.length : data.length);
    if (levels.get(dcPinId) === true) {
      commands.at(-1)?.data.push(...data);
    } else {
      commands.push({ code: data[0] ?? 0, data: [] });
    }
  }
  return commands;
}

/** The init table of the C driver without its delays. */
async function tableOf(chip: string): Promise<readonly WireCommand[]> {
  const path = join(import.meta.dir, `../../packages/compiler/src/drivers/${chip.toLowerCase()}.c`);
  const source = await Bun.file(path).text();
  const table = source.split(`PANIO_${chip}_INIT[] PANIO_PROGMEM = {`)[1]?.split("};")[0] ?? "";
  const bytes = table
    .replaceAll(/\/\*.*?\*\//gu, "")
    .replaceAll(`PANIO_${chip}_DELAY`, "0x80")
    .match(/\w+/gu)
    ?.map(Number);
  const commands: WireCommand[] = [];
  for (let at = 0; bytes !== undefined && at < bytes.length;) {
    const [code = 0, count = 0] = bytes.slice(at, at + 2);
    const length = count & 0x7f;
    commands.push({ code, data: bytes.slice(at + 2, at + 2 + length) });
    at += 2 + length + (count >> 7);
  }
  return commands;
}

const PANELS = [
  { name: "ILI9341", Panel: ILI9341, frequency: 10_000_000, last: 270, isWide: false },
  { name: "ILI9486", Panel: ILI9486, frequency: 15_000_000, last: 390, isWide: true },
] as const;

test.each(PANELS)("$name sends the init sequence of the C driver", async (panelSpec) => {
  const { name, Panel, frequency, last, isWide } = panelSpec;
  const mock = new MockHal();
  const { spi0, pins } = createBoard(mock.hal, 2);
  const wiring = { sck: pins.GP2, mosi: pins.GP3, dc: pins.GP6, rst: pins.GP7 };
  const panel = new Panel(spi0, { ...wiring, width: 8, height: 20 });
  expect(await panel.flush()).toEqual(err("timeout"));
  panel.attachHal(mock.hal);
  expect(mock.spiConfigs).toMatchObject([{ frequency: hz(frequency), mode: 0 }]);
  const init = panel.init();
  await mock.advance(9);
  expect(mock.level(pins.GP7)).toBe(false);
  await mock.advance(120);
  expect([mock.level(pins.GP7), mock.spiWrites.length]).toEqual([true, 0]);
  await mock.advance(last - 130);
  expect(await Promise.race([init, Promise.resolve("waiting")])).toBe("waiting");
  await mock.advance(1);
  expect(await init).toEqual(DONE);
  const table = await tableOf(name);
  expect(table.length).toBeGreaterThan(13);
  expect(commandsOf(mock, pins.GP6.id, isWide)).toEqual(table);
  mock.spiFault = "overrun";
  expect(await panel.flush()).toEqual(err("overrun"));
});

test("ILI9486 selects 18-bit color on native SPI and is otherwise set up alike", async () => {
  const mock = new MockHal();
  const { spi0, pins } = createBoard(mock.hal, 2);
  const wiring = { sck: pins.GP2, mosi: pins.GP3, dc: pins.GP6, width: 8, height: 20 };
  const panel = new ILI9486(spi0, { ...wiring, busMode: "spi8" });
  panel.attachHal(mock.hal);
  const init = panel.init();
  await mock.advance(260);
  expect(await init).toEqual(DONE);
  const table = await tableOf("ILI9486");
  const expected = table.map(({ code, data }) => ({ code, data: code === 0x3a ? [0x66] : data }));
  expect(commandsOf(mock, pins.GP6.id, false)).toEqual(expected);
});

test.each(["shift16", "spi8"] as const)("ILI9486 shows its canvas over %s", async (busMode) => {
  for (const wired of ["shift16", "spi8"] as const) {
    const { board, sim, hal, panel, after } = setup();
    sim.attachSpi(0, new VirtualILI9486({ dcPinId: panel.dc.id, busMode: wired }), panel.cs.id);
    const lcd = new ILI9486(board.spi0, { ...panel, height: 10, busMode });
    lcd.attachHal(hal);
    await after(400, lcd.init());
    for (const [index, color] of [0xf8_00, 0x07_e0, 0x00_1f, 0x12_34, 0xff_ff].entries()) {
      lcd.canvas.fillRect(index * 64, 0, 64, 10, color);
    }
    expect(await lcd.flush()).toEqual(DONE);
    const [display] = sim.snapshot().displays;
    const shown = display?.pixels.slice(0, 320 * 10 * 2);
    if (wired === busMode) {
      expect(display?.displayOn).toBe(true);
      expect(shown).toEqual([...lcd.canvas.raw()]);
    } else {
      expect(shown?.every((byte) => byte === 0)).toBe(true);
    }
    await sim.dispose();
  }
});

test("ILI9341 shows its canvas from the top left corner of the panel", async () => {
  const { board, sim, hal, panel, after } = setup();
  sim.attachSpi(0, new VirtualILI9341({ dcPinId: panel.dc.id }), panel.cs.id);
  const lcd = new ILI9341(board.spi0, panel);
  expect([lcd.canvas.width, lcd.canvas.height]).toEqual([240, 320]);
  lcd.attachHal(hal);
  expect(await after(300, lcd.init())).toEqual(DONE);
  lcd.canvas.fillRect(20, 30, 100, 200, 0x12_34);
  lcd.canvas.pixel(239, 319, 0xf8_00);
  expect(await lcd.flush()).toEqual(DONE);
  const [display] = sim.snapshot().displays;
  expect(display).toMatchObject({ kind: "ili9341", width: 240, height: 320, displayOn: true });
  expect(display?.pixels).toEqual([...lcd.canvas.raw()]);
  await sim.dispose();
});

test("ILI9486 fills the panel with bands and rejects regions beyond it", async () => {
  const { board, sim, hal, panel, after } = setup();
  sim.attachSpi(0, new VirtualILI9486({ dcPinId: panel.dc.id }), panel.cs.id);
  const lcd = new ILI9486(board.spi0, { ...panel, height: 60 });
  lcd.attachHal(hal);
  expect(await after(400, lcd.init())).toEqual(DONE);
  for (let band = 0; band < 8; band += 1) {
    lcd.canvas.clear(0x01_01 * (band + 1));
    expect(await lcd.flushRegion(0, band * 60)).toEqual(DONE);
  }
  const pixel = (x: number, y: number) => {
    const at = (y * 320 + x) * 2;
    return sim.snapshot().displays[0]?.pixels.slice(at, at + 2);
  };
  expect([pixel(0, 0), pixel(319, 59), pixel(0, 60)]).toEqual([
    [1, 1],
    [1, 1],
    [2, 2],
  ]);
  expect(pixel(319, 479)).toEqual([8, 8]);
  lcd.canvas.clear(0xff_ff);
  const outside = [
    [0, 421],
    [1, 0],
    [-1, 0],
    [0, -1],
    [0, 65_536],
    [0, 0.5],
    [Number.NaN, 0],
    [0, Number.POSITIVE_INFINITY],
  ] as const;
  for (const [x, y] of outside) {
    expect(await lcd.flushRegion(x, y)).toEqual(err("invalid_region"));
  }
  expect([pixel(0, 0), pixel(319, 479)]).toEqual([
    [1, 1],
    [8, 8],
  ]);
  await sim.dispose();
});

test("ILI9486 flushes 8 rows and ILI9341 16 rows at a time", async () => {
  const mock = new MockHal();
  const { spi0, pins } = createBoard(mock.hal, 2);
  const wiring = { sck: pins.GP2, mosi: pins.GP3, dc: pins.GP6, width: 2, height: 20 };
  const chunks = [];
  for (const Panel of [ILI9341, ILI9486]) {
    const panel = new Panel(spi0, wiring);
    panel.attachHal(mock.hal);
    mock.spiWrites.length = 0;
    expect(await panel.flush()).toEqual(DONE);
    chunks.push(mock.spiWrites.slice(5).map(({ data }) => data.length));
  }
  expect(chunks).toEqual([
    [64, 16],
    [32, 32, 16],
  ]);
});

test("Panels and their virtual chips reject sides that they do not have", () => {
  const { board, panel, spi } = setup();
  const paper = { ...spi, dc: panel.dc, busy: panel.rst };
  const dcPinId = panel.dc.id;
  for (const side of [0, -1, 1.5, Number.NaN]) {
    expect(() => new ILI9341(board.spi0, { ...panel, width: side })).toThrow(RangeError);
    expect(() => new SSD1680(board.spi0, { ...paper, height: side })).toThrow(RangeError);
    expect(() => new VirtualSSD1680({ dcPinId, width: side })).toThrow(RangeError);
    expect(() => new VirtualSSD1680({ dcPinId, height: side })).toThrow(RangeError);
  }
  expect(() => new ILI9341(board.spi0, { ...panel, width: 241 })).toThrow(RangeError);
  expect(() => new ILI9341(board.spi0, { ...panel, height: 321 })).toThrow(RangeError);
  expect(() => new ILI9486(board.spi0, { ...panel, width: 321 })).toThrow(RangeError);
  expect(() => new ILI9486(board.spi0, { ...panel, height: 481 })).toThrow(RangeError);
  expect(() => new SSD1680(board.spi0, { ...paper, width: 129 })).toThrow(RangeError);
  expect(() => new SSD1680(board.spi0, { ...paper, height: 297 })).toThrow(RangeError);
  expect(() => new VirtualSSD1680({ dcPinId, width: 129 })).toThrow(RangeError);
  expect(() => new VirtualSSD1680({ dcPinId, height: 297 })).toThrow(RangeError);
});

test("SPI frequencies are positive integers and I2C addresses have 7 bits", () => {
  const { board, sim, panel, spi, i2c } = setup();
  const card = { ...spi, miso: sim.pin("GP16"), cs: panel.cs };
  for (const value of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const frequency = hz(value);
    expect(() => new ILI9486(board.spi0, { ...panel, frequency })).toThrow(RangeError);
    expect(() => new RC522(board.spi0, { ...card, frequency })).toThrow(RangeError);
  }
  for (const address of [-1, 0x80, 0.5, Number.NaN]) {
    expect(() => new MPU6500(board.i2c0, { ...i2c, address })).toThrow(RangeError);
    expect(() => new VirtualMPU6500({ address })).toThrow(RangeError);
    expect(() => new VirtualADXL345({ address })).toThrow(RangeError);
  }
  expect(() => new MPU6500(board.i2c0, { ...i2c, address: 0x7f })).not.toThrow();
});

/** RST and BUSY are wired to the panel. */
function setupPaper(size: { readonly width?: number; readonly height?: number } = {}) {
  const context = setup();
  const { board, sim, hal, panel } = context;
  const busy = sim.pin("GP22");
  const paper = new VirtualSSD1680({
    dcPinId: panel.dc.id,
    setBusy: (high) => sim.setPin(busy, high),
    ...size,
  });
  sim.attachSpi(0, paper, panel.cs.id);
  sim.subscribe((event) => {
    if (event.type === "pin_change" && event.pinId === panel.rst.id && !event.level) {
      paper.reset();
    }
  });
  const screen = new SSD1680(board.spi0, { ...panel, busy, ...size });
  screen.attachHal(hal);
  return { ...context, busy, paper, screen };
}

test.each([
  { width: 128, height: 296 },
  { width: 122, height: 250 },
])("SSD1680 shows its canvas in black after a refresh, %p", async (size) => {
  const { sim, paper, screen, after } = setupPaper(size);
  expect(await after(30, screen.init())).toEqual(DONE);
  screen.canvas.text(3, 5, "Panio");
  screen.canvas.line(0, 0, size.width - 1, size.height - 1);
  screen.canvas.rect(0, 0, size.width, size.height);
  const flush = screen.flush();
  await sim.advance(1999);
  expect(paper.snapshot().busy).toBe(true);
  expect(paper.frame()).toMatchObject({ ...size, displayOn: false });
  await sim.advance(6);
  expect(await flush).toEqual(DONE);
  expect(paper.frame()).toMatchObject({ ...size, inverted: true, displayOn: true });
  expect(paper.frame().pixels).toEqual(screen.canvas.raw());
  await sim.dispose();
});

test("SSD1680 sleeps until init resets it and keeps its image", async () => {
  const { sim, paper, screen, after } = setupPaper();
  await after(30, screen.init());
  screen.canvas.fillRect(8, 8, 16, 16);
  expect(await after(2010, screen.flush())).toEqual(DONE);
  const image = paper.frame().pixels;
  expect(await screen.sleep()).toEqual(DONE);
  expect(paper.snapshot()).toMatchObject({ asleep: true });
  screen.canvas.clear();
  const flush = screen.flush();
  await sim.advance(4999);
  expect(await Promise.race([flush, Promise.resolve("waiting")])).toBe("waiting");
  await sim.advance(1);
  expect(await flush).toEqual(err("timeout"));
  expect(paper.frame().pixels).toEqual(image);
  expect(await after(30, screen.init())).toEqual(DONE);
  expect(await after(2010, screen.flush())).toEqual(DONE);
  expect(paper.frame().pixels.every((page) => page === 0)).toBe(true);
  await sim.dispose();
});

test("SSD1680 sends nothing until the panel has finished a refresh", async () => {
  const { board, sim, hal, spi, panel, busy, paper, after } = setupPaper();
  const screen = new SSD1680(board.spi0, { ...spi, cs: panel.cs, dc: panel.dc, busy });
  screen.attachHal(hal);
  await after(30, screen.init());
  screen.canvas.fillRect(0, 0, 8, 8);
  const lost = screen.flush();
  await sim.advance(100);
  screen.detachHal();
  screen.attachHal(hal);
  screen.canvas.fillRect(64, 64, 8, 8);
  const flush = screen.flush();
  const sleep = screen.sleep();
  await sim.advance(1890);
  expect(await lost).toEqual(err("timeout"));
  expect(paper.frame().displayOn).toBe(false);
  await sim.advance(2030);
  expect([await flush, await sleep]).toEqual([DONE, DONE]);
  expect(paper.frame().pixels).toEqual(screen.canvas.raw());
  expect(paper.snapshot().asleep).toBe(true);
  await sim.dispose();
});

test("SSD1680 leaves its pins alone once it is detached", async () => {
  const { sim, hal, screen, after } = setupPaper();
  const spy = spyOnPins(hal);
  screen.attachHal(spy.hal);
  const reset = screen.init();
  await sim.advance(5);
  screen.detachHal();
  await sim.advance(100);
  expect(await reset).toEqual(err("timeout"));
  expect(spy.calls).toEqual(["write GP21 false"]);
  screen.attachHal(spy.hal);
  await after(30, screen.init());
  const flush = screen.flush();
  await sim.advance(12);
  screen.detachHal();
  spy.calls.length = 0;
  await sim.advance(3000);
  expect(await flush).toEqual(err("timeout"));
  expect(spy.calls).toBeEmpty();
  await sim.dispose();
});

/* ---- Touch and motion ---- */

test("FT6336U reports up to two touches", async () => {
  const { board, sim, hal, i2c } = setup();
  const panel = new VirtualFT6336U();
  sim.attachI2c(0, panel);
  const touch = new FT6336U(board.i2c0, i2c);
  touch.attachHal(hal);
  expect(await touch.read()).toEqual(err("not_initialized"));
  expect(await touch.init()).toEqual(DONE);
  const none = { touches: 0, x: 0, y: 0, x2: 0, y2: 0 };
  expect(await touch.read()).toEqual(ok(none));
  panel.setTouch(239, 319);
  expect(await touch.read()).toEqual(ok({ ...none, touches: 1, x: 239, y: 319 }));
  panel.setTouches({ x: 1, y: 258 }, { x: 256, y: 4 });
  expect(await touch.read()).toEqual(ok({ touches: 2, x: 1, y: 258, x2: 256, y2: 4 }));
  panel.release();
  expect(await touch.read()).toEqual(ok(none));
  expect(() => panel.setTouch(4096, 0)).toThrow(RangeError);
  await sim.dispose();
});

test("FT6336U rejects a chip with another ID", async () => {
  const mock = new MockHal();
  const { i2c0, pins } = createBoard(mock.hal, 2);
  const touch = new FT6336U(i2c0, { sda: pins.GP4, scl: pins.GP5 });
  mock.i2cRegisters[0xa8] = 0x11;
  mock.i2cRegisters[0xa3] = 0x36;
  touch.attachHal(mock.hal);
  expect(await touch.init()).toEqual(err("wrong_chip_id"));
  expect(await touch.read()).toEqual(err("not_initialized"));
  mock.i2cRegisters[0xa3] = 0x64;
  mock.i2cRegisters[0xa8] = 0x21;
  expect(await touch.init()).toEqual(err("wrong_chip_id"));
  for (const vendor of [0x11, 0x01]) {
    mock.i2cRegisters[0xa8] = vendor;
    expect(await touch.init()).toEqual(DONE);
  }
  mock.i2cRegisters[0x02] = 0xff;
  expect(await touch.read()).toMatchObject(ok({ touches: 0, x: 0 }));
  mock.i2cFault = "nack";
  expect(await touch.read()).toEqual(err("nack"));
});

const SIX_AXIS = [
  ["MPU6500", MPU6500, VirtualMPU6500],
  ["MPU6886", MPU6886, VirtualMPU6886],
] as const;
const NINE_AXIS = [
  ["MPU9250", MPU9250, VirtualMPU9250],
  ["MPU9255", MPU9255, VirtualMPU9255],
] as const;

test.each([...SIX_AXIS, ...NINE_AXIS])(
  "%s reads what its virtual chip measures",
  async (_, Driver, Chip) => {
    const { board, sim, hal, i2c, after } = setup();
    const chip = new Chip({ address: 0x69 });
    sim.attachI2c(0, chip);
    if ("magnetometer" in chip) {
      sim.attachI2c(0, chip.magnetometer);
    }
    const imu = new Driver(board.i2c0, { ...i2c, address: 0x69 });
    imu.attachHal(hal);
    expect(await imu.read()).toEqual(err("not_initialized"));
    expect(await after(60, imu.init())).toEqual(DONE);
    chip.setAccel(0.5, -1.25, 1.75);
    chip.setGyro(-250, 12.5, 100);
    for (const temperatureC of [-10, 25, 60]) {
      chip.setTemperature(temperatureC);
      const reading = await after(20, imu.read());
      const { ax, ay, az, gx, gy, gz, tempC } = reading.ok ? reading.value : expect.unreachable();
      expect([ax, ay, az]).toEqual([0.5, -1.25, 1.75]);
      expect(gx).toBeCloseTo(-250, 1);
      expect(gy).toBeCloseTo(12.5, 1);
      expect(gz).toBeCloseTo(100, 1);
      expect(tempC).toBeCloseTo(temperatureC, 2);
    }
    await sim.dispose();
  },
);

async function setupNineAxis(
  Driver: typeof MPU9250 | typeof MPU9255,
  Chip: typeof VirtualMPU9250 | typeof VirtualMPU9255,
) {
  const context = setup();
  const { board, sim, hal, i2c, after } = context;
  const chip = new Chip();
  sim.attachI2c(0, chip);
  const imu = new Driver(board.i2c0, i2c);
  imu.attachHal(hal);
  expect(await after(70, imu.init())).toEqual(err("nack"));
  sim.attachI2c(0, chip.magnetometer);
  return { ...context, imu, compass: chip.magnetometer };
}

test.each(NINE_AXIS)(
  "%s adjusts its magnetometer to the factory's values",
  async (_, Driver, Chip) => {
    const { sim, imu, compass, after } = await setupNineAxis(Driver, Chip);
    compass.setAdjustment(176, 177, 80);
    expect(await after(70, imu.init())).toEqual(DONE);
    for (const [x, y, z] of [
      [15, -30, 45],
      [-2400, 0.15, 2400],
    ] as const) {
      compass.setField(x, y, z);
      const reading = await after(20, imu.read());
      expect(reading.ok && reading.value.mx).toBeCloseTo(x, 0);
      expect(reading.ok && reading.value.my).toBeCloseTo(y, 0);
      expect(reading.ok && reading.value.mz).toBeCloseTo(z, 0);
    }
    await sim.dispose();
  },
);

test("MPU9250 waits for a new sample and rejects one that has overflowed", async () => {
  const { sim, imu, compass, after } = await setupNineAxis(MPU9250, VirtualMPU9250);
  expect(await after(70, imu.init())).toEqual(DONE);
  expect((await imu.read()).ok).toBe(true);
  const next = imu.read();
  await sim.advance(1);
  expect(await Promise.race([next, Promise.resolve("waiting")])).toBe("waiting");
  await sim.advance(10);
  expect((await next).ok).toBe(true);
  for (const [x, y, z] of [
    [4913, 0, 0],
    [-2000, 2000, 1000],
  ] as const) {
    compass.setField(x, y, z);
    expect(await after(20, imu.read())).toEqual(err("sensor_error"));
  }
  compass.setField(4900, 0, 0);
  expect((await after(20, imu.read())).ok).toBe(true);
  await sim.dispose();
});

test("Each MPU driver accepts only its own chip", async () => {
  const chips = [...SIX_AXIS, ...NINE_AXIS];
  for (const [name, Driver] of chips) {
    const accepted: string[] = [];
    for (const [other, , Chip] of chips) {
      const { board, sim, hal, i2c, after } = setup();
      const chip = new Chip();
      sim.attachI2c(0, chip);
      if ("magnetometer" in chip) {
        sim.attachI2c(0, chip.magnetometer);
      }
      const imu = new Driver(board.i2c0, i2c);
      imu.attachHal(hal);
      const init = await after(70, imu.init());
      if (init.ok) {
        accepted.push(other);
      } else {
        expect(init).toEqual(err("wrong_chip_id"));
      }
      await sim.dispose();
    }
    expect(accepted).toEqual([name]);
  }
});

test("The magnetometer of an MPU9250 is on the bus only in bypass mode", async () => {
  const { board, sim, hal } = setup();
  const chip = new VirtualMPU9250();
  sim.attachI2c(0, chip);
  sim.attachI2c(0, chip.magnetometer);
  const id = new Uint8Array(1);
  await hal.i2c.writeRead(board.i2c0, 0x0c, Uint8Array.of(0), id);
  expect(id[0]).toBe(0xff);
  await hal.i2c.write(board.i2c0, 0x68, Uint8Array.of(0x37, 0x02));
  await hal.i2c.writeRead(board.i2c0, 0x0c, Uint8Array.of(0), id);
  expect(id[0]).toBe(0x48);
  await sim.dispose();
});

test.each([
  ["MPU6500", MPU6500, VirtualMPU6500, 50],
  ["ADXL345", ADXL345, VirtualADXL345, 12],
  ["QMC5883L", QMC5883L, VirtualQMC5883L, 10],
  ["ITG3205", ITG3205, VirtualITG3205, 50],
] as const)("%s is ready once it has its first sample", async (_, Driver, Chip, settleMs) => {
  const { board, sim, hal, i2c } = setup();
  sim.attachI2c(0, new Chip());
  const sensor = new Driver(board.i2c0, i2c);
  sensor.attachHal(hal);
  const init = sensor.init();
  const read = sensor.read();
  await sim.advance(settleMs - 1);
  expect(await Promise.race([init, read, Promise.resolve("waiting")])).toBe("waiting");
  await sim.advance(1);
  expect(await init).toEqual(DONE);
  expect((await read).ok).toBe(true);
  await sim.dispose();
});

test("Overlapping inits of a sensor run one after the other", async () => {
  const mock = new MockHal();
  const { i2c0, pins } = createBoard(mock.hal, 2);
  const imu = new MPU6500(i2c0, { sda: pins.GP4, scl: pins.GP5 });
  mock.i2cRegisters[0x75] = 0x70;
  imu.attachHal(mock.hal);
  const inits = Promise.all([imu.init(), imu.init()]);
  await mock.advance(100);
  expect(await inits).toEqual([DONE, DONE]);
  const registers = mock.i2cWrites.map(({ data }) => data[0]);
  expect(registers).toEqual([0x6b, 0x1b, 0x1c, 0x6b, 0x1b, 0x1c]);
});

test.each([
  ["MPU6500", MPU6500, VirtualMPU6500],
  ["BMP085", BMP085, VirtualBMP085],
] as const)("An init that outlives its attachment leaves the %s ready", async (_, Driver, Chip) => {
  const { board, sim, hal, i2c, after } = setup();
  sim.attachI2c(0, new Chip());
  const writeRead: Hal["i2c"]["writeRead"] = async (...transfer) => {
    await hal.clock.sleep(ms(200));
    return hal.i2c.writeRead(...transfer);
  };
  const sensor = new Driver(board.i2c0, i2c);
  sensor.attachHal({ ...hal, i2c: { ...hal.i2c, writeRead } });
  const stale = sensor.init();
  await sim.advance(10);
  sensor.attachHal(hal);
  expect(await after(60, sensor.init())).toEqual(DONE);
  expect(await after(200, stale)).toEqual(err("bus_error"));
  const read = sensor.read();
  await sim.advance(20);
  expect((await read).ok).toBe(true);
  await sim.dispose();
});

test("A sensor detached during init has to be initialized again", async () => {
  const { board, sim, hal, i2c, after } = setup();
  sim.attachI2c(0, new VirtualMPU6500());
  const imu = new MPU6500(board.i2c0, i2c);
  imu.attachHal(hal);
  const stale = imu.init();
  await sim.advance(10);
  imu.detachHal();
  expect(await imu.init()).toEqual(err("bus_error"));
  imu.attachHal(hal);
  await sim.advance(50);
  expect(await stale).toEqual(err("bus_error"));
  expect(await imu.read()).toEqual(err("not_initialized"));
  expect(await after(60, imu.init())).toEqual(DONE);
  expect((await imu.read()).ok).toBe(true);
  await sim.dispose();
});

/* ---- GY-85 ---- */

test("The chips of a GY-85 share a bus and read what their virtual chips measure", async () => {
  const { board, sim, hal, i2c, after } = setup();
  const chips = {
    accel: new VirtualADXL345(),
    compass: new VirtualQMC5883L(),
    gyro: new VirtualITG3205(),
    baro: new VirtualBMP085(),
  };
  for (const chip of Object.values(chips)) {
    sim.attachI2c(0, chip);
  }
  const accel = new ADXL345(board.i2c0, i2c);
  const compass = new QMC5883L(board.i2c0, i2c);
  const gyro = new ITG3205(board.i2c0, i2c);
  const baro = new BMP085(board.i2c0, i2c);
  const sensors = [accel, compass, gyro, baro];
  for (const sensor of sensors) {
    sensor.attachHal(hal);
    expect(await sensor.read()).toEqual(err("not_initialized"));
  }
  const inits = Promise.all(sensors.map(async (sensor) => sensor.init()));
  expect(await after(60, inits)).toEqual([DONE, DONE, DONE, DONE]);
  chips.accel.setAccel(0.39, -1.95, 9);
  chips.compass.setField(20, -48.5, 700);
  chips.gyro.setGyro(-2000, 8, 0);
  chips.gyro.setTemperature(-5);
  chips.baro.setReading({ temperatureC: 15, pressurePa: 69_964 });
  const g = await accel.read();
  expect(g.ok && g.value.x).toBeCloseTo(0.39, 6);
  expect(g.ok && g.value.y).toBeCloseTo(-1.95, 6);
  expect(g.ok && g.value.z).toBeCloseTo(511 * 0.0039, 6);
  const field = await compass.read();
  expect(field.ok && field.value.xUt).toBeCloseTo(20, 6);
  expect(field.ok && field.value.yUt).toBeCloseTo(-48.5, 6);
  expect(field.ok && field.value.zUt).toBeCloseTo(700, 6);
  const rates = await gyro.read();
  expect(rates).toEqual(ok({ gx: -2000, gy: 8, gz: 0, tempC: -5 }));
  const climate = await after(12, baro.read());
  expect(climate.ok && climate.value.temperatureC).toBe(15);
  expect(climate.ok && Math.abs(climate.value.pressurePa - 69_964)).toBeLessThan(5);
  chips.compass.setField(1093, 0, 0);
  expect(await compass.read()).toEqual(err("sensor_error"));
  chips.compass.setField(1092, 0, -1092);
  expect((await compass.read()).ok).toBe(true);
  await sim.dispose();
});

test("ADXL345 and BMP085 reject other chips", async () => {
  const mock = new MockHal();
  const { i2c0, pins } = createBoard(mock.hal, 2);
  for (const Sensor of [ADXL345, BMP085]) {
    const sensor = new Sensor(i2c0, { sda: pins.GP4, scl: pins.GP5 });
    sensor.attachHal(mock.hal);
    expect(await sensor.init()).toEqual(err("wrong_chip_id"));
  }
  expect(mock.i2cWrites).toBeEmpty();
});

/** Answers like the chip in the example of the datasheet. */
class ExampleBarometer implements VirtualI2cDevice {
  readonly kind = "example";
  readonly address = 0x77;
  readonly conversions: number[] = [];
  readonly #registers = new Uint8Array(256);
  #pointer = 0;

  constructor(trimming: readonly number[]) {
    this.#registers[0xd0] = 0x55;
    const view = new DataView(this.#registers.buffer);
    for (const [index, word] of trimming.entries()) {
      view.setInt16(0xaa + 2 * index, word);
    }
  }

  write([register = 0, value]: Uint8Array): void {
    this.#pointer = register;
    if (value !== undefined) {
      this.conversions.push(value);
      const raw = value === 0x2e ? 27_898 : 23_843;
      this.#registers.set([raw >> 8, raw & 0xff, 0xc0], 0xf6);
    }
  }

  read(into: Uint8Array): void {
    into.set(this.#registers.subarray(this.#pointer, this.#pointer + into.length));
  }
}

const EXAMPLE = [408, -72, -14_383, 32_741, 32_757, 23_153, 6190, 4, -32_768, -8711, 2868];

test("BMP085 computes the example of the datasheet, one read at a time", async () => {
  const { board, sim, hal, i2c, after } = setup();
  const chip = new ExampleBarometer(EXAMPLE);
  sim.attachI2c(0, chip);
  const baro = new BMP085(board.i2c0, i2c);
  baro.attachHal(hal);
  expect(await baro.init()).toEqual(DONE);
  const reads = await after(24, Promise.all([baro.read(), baro.read()]));
  const example = ok({ temperatureC: 15, pressurePa: 69_964 });
  expect(reads).toEqual([example, example]);
  expect(chip.conversions).toEqual([0x2e, 0x34, 0x2e, 0x34]);
  await sim.dispose();
});

test("BMP085 follows its virtual chip over the whole range", async () => {
  const { board, sim, hal, i2c, after } = setup();
  const chip = new VirtualBMP085();
  sim.attachI2c(0, chip);
  const baro = new BMP085(board.i2c0, i2c);
  baro.attachHal(hal);
  await baro.init();
  for (const temperatureC of [-40, 0, 21.3, 85]) {
    for (const pressurePa of [30_000, 101_325, 110_000]) {
      chip.setReading({ temperatureC, pressurePa });
      const reading = await after(12, baro.read());
      expect(reading.ok && reading.value.temperatureC).toBeCloseTo(temperatureC, 0);
      expect(reading.ok && Math.abs(reading.value.pressurePa - pressurePa)).toBeLessThan(12);
    }
  }
  await sim.dispose();
});

test("BMP085 rejects a calibration with a word of 0 or 0xFFFF", async () => {
  for (const [index] of EXAMPLE.entries()) {
    for (const word of [0, -1]) {
      const { board, sim, hal, i2c } = setup();
      sim.attachI2c(0, new ExampleBarometer(EXAMPLE.with(index, word)));
      const baro = new BMP085(board.i2c0, i2c);
      baro.attachHal(hal);
      expect(await baro.init()).toEqual(err("sensor_error"));
      expect(await baro.read()).toEqual(err("not_initialized"));
      await sim.dispose();
    }
  }
});

/* ---- RC522 ---- */

function setupReader() {
  const context = setup();
  const { board, sim, hal, spi } = context;
  const wiring = { ...spi, miso: sim.pin("GP16"), cs: sim.pin("GP13"), rst: sim.pin("GP12") };
  const chip = new VirtualRC522();
  const reader = new RC522(board.spi0, wiring);
  reader.attachHal(hal);
  return { ...context, chip, reader, csPinId: wiring.cs.id };
}

const NO_CARD = { present: false, uidLen: 0, uid0: 0, uid1: 0, uid2: 0, uid3: 0 };
const CARD = { present: true, uidLen: 4, uid0: 0xde, uid1: 0xad, uid2: 0xbe, uid3: 0xef };

test("RC522 finds a card for as long as it is at the reader", async () => {
  const { sim, chip, reader, csPinId, after } = setupReader();
  sim.attachSpi(0, chip, csPinId);
  expect(await after(120, reader.init())).toEqual(DONE);
  expect(await after(50, reader.readUid())).toEqual(ok(NO_CARD));
  chip.presentCard([0xde, 0xad, 0xbe, 0xef]);
  for (let round = 0; round < 3; round += 1) {
    expect(await after(50, reader.readUid())).toEqual(ok(CARD));
  }
  chip.removeCard();
  expect(await after(50, reader.readUid())).toEqual(ok(NO_CARD));
  await sim.dispose();
});

test.each([
  [[0x04, 0xa1, 0xb2, 0xc3, 0xd4, 0xe5, 0xf6]],
  [[0x04, 0xa1, 0xb2, 1, 2, 3, 4, 5, 6, 7]],
])("RC522 reads the first three bytes of the UID %p", async (uid) => {
  const { sim, chip, reader, csPinId, after } = setupReader();
  sim.attachSpi(0, chip, csPinId);
  await after(120, reader.init());
  chip.presentCard(uid);
  const card = { present: true, uidLen: 3, uid0: 0x04, uid1: 0xa1, uid2: 0xb2, uid3: 0 };
  expect(await after(50, reader.readUid())).toEqual(ok(card));
  expect(() => chip.presentCard([1, 2, 3])).toThrow(RangeError);
  await sim.dispose();
});

/** The first byte of a transfer, the byte of the answer and the bits of it to flip. */
type Garbling = readonly [address: number, index: number, bits: number];

function garble(hal: Hal, [address, index, bits]: Garbling): Hal {
  const transfer: Hal["spi"]["transfer"] = async (bus, data, into) => {
    const result = await hal.spi.transfer(bus, data, into);
    if (data[0] === address) {
      into[index] = (into[index] ?? 0) ^ bits;
    }
    return result;
  };
  return { ...hal, spi: { ...hal.spi, transfer } };
}

test.each([
  ["a wrong check byte", [0x92, 3, 0x08], undefined],
  ["a buffer overflow", [0x8c, 1, 0x10], undefined],
  ["a collision", [0x8c, 1, 0x08], undefined],
  ["a parity error", [0x8c, 1, 0x02], undefined],
  ["a protocol error", [0x8c, 1, 0x01], undefined],
  ["a missing byte", [0x8c, 2, 0x03], undefined],
  ["an incomplete last byte", [0x8c, 3, 0x04], undefined],
  ["an overheated reader", [0x8c, 1, 0x40], "sensor_error"],
  ["a failed write to the FIFO", [0x8c, 1, 0x80], "sensor_error"],
] as const)("RC522 finds no card in an answer with %s", async (_, garbling, fault) => {
  const { sim, hal, chip, reader, csPinId, after } = setupReader();
  sim.attachSpi(0, chip, csPinId);
  reader.attachHal(garble(hal, garbling));
  expect(await after(120, reader.init())).toEqual(DONE);
  chip.presentCard([0xde, 0xad, 0xbe, 0xef]);
  const card = await after(50, reader.readUid());
  expect(card).toEqual(fault === undefined ? ok(NO_CARD) : err(fault));
  await sim.dispose();
});

test("RC522 fails to start while MISO is stuck low", async () => {
  const { sim, reader, csPinId, after } = setupReader();
  const stuck = { kind: "stuck", transfer: (_: Uint8Array, into: Uint8Array) => into.fill(0) };
  sim.attachSpi(0, stuck, csPinId);
  expect(await after(120, reader.init())).toEqual(err("timeout"));
  await sim.dispose();
});

test("RC522 leaves its reset pin alone once it is detached", async () => {
  const { sim, hal, reader } = setupReader();
  const spy = spyOnPins(hal);
  reader.attachHal(spy.hal);
  const init = reader.init();
  await sim.advance(5);
  reader.detachHal();
  await sim.advance(100);
  expect(await init).toEqual(err("timeout"));
  expect(spy.calls).toEqual(["write GP12 false"]);
  await sim.dispose();
});

test("RC522 fails to start without a chip and reports nothing when detached", async () => {
  const { sim, reader, after } = setupReader();
  expect(await after(120, reader.init())).toEqual(err("timeout"));
  reader.detachHal();
  expect(await reader.readUid()).toEqual(err("timeout"));
  await sim.dispose();
});

test("RC522 and ILI9341 take turns on a shared bus", async () => {
  const { board, sim, hal, panel, chip, reader, csPinId, after } = setupReader();
  sim.attachSpi(0, chip, csPinId);
  sim.attachSpi(0, new VirtualILI9341({ dcPinId: panel.dc.id }), panel.cs.id);
  const lcd = new ILI9341(board.spi0, { ...panel, width: 16, height: 40 });
  lcd.attachHal(hal);
  expect(await after(400, Promise.all([reader.init(), lcd.init()]))).toEqual([DONE, DONE]);
  chip.presentCard([0xde, 0xad, 0xbe, 0xef]);
  lcd.canvas.clear(0x12_34);
  const both = Promise.all([reader.readUid(), lcd.flush(), reader.readUid()]);
  expect(await after(100, both)).toEqual([ok(CARD), DONE, ok(CARD)]);
  const display = sim.snapshot().displays.find(({ kind }) => kind === "ili9341");
  expect(display?.pixels.slice(0, 32)).toEqual([...lcd.canvas.raw().subarray(0, 32)]);
  await sim.dispose();
});
