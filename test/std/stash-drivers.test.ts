import { expect, test } from "bun:test";

import * as hal from "@0xp/panio/hal";
import { type Hal, type Result, err, hz, ms, ok, us } from "@0xp/panio/hal";
import { type VirtualI2cDevice, createSimBoard } from "@0xp/panio/hal-sim";
import * as std from "@0xp/panio/std";
import { I2cDevice, SpiDevice } from "@0xp/panio/std/bus";
import { AS5600 } from "@0xp/panio/std/drivers/as5600";
import { GC9A01 } from "@0xp/panio/std/drivers/gc9a01";
import { HX711, type Hx711Options } from "@0xp/panio/std/drivers/hx711";
import { INA226 } from "@0xp/panio/std/drivers/ina226";
import { INA3221 } from "@0xp/panio/std/drivers/ina3221";
import { LD2410C } from "@0xp/panio/std/drivers/ld2410c";
import { MT6701 } from "@0xp/panio/std/drivers/mt6701";
import { SSD1306 } from "@0xp/panio/std/drivers/ssd1306";
import { ST7789 } from "@0xp/panio/std/drivers/st7789";
import * as gpio from "@0xp/panio/std/gpio";
import { HIGH, In, LOW, NONE, Out } from "@0xp/panio/std/gpio";
import { Motor } from "@0xp/panio/std/motor";

import { VirtualAS5600 } from "../../packages/hal-sim/src/devices/as5600.ts";
import { VirtualGC9A01 } from "../../packages/hal-sim/src/devices/gc9a01.ts";
import { VirtualHX711 } from "../../packages/hal-sim/src/devices/hx711.ts";
import { VirtualINA226 } from "../../packages/hal-sim/src/devices/ina226.ts";
import { VirtualINA3221 } from "../../packages/hal-sim/src/devices/ina3221.ts";
import { VirtualLD2410C } from "../../packages/hal-sim/src/devices/ld2410c.ts";
import { VirtualMT6701 } from "../../packages/hal-sim/src/devices/mt6701.ts";
import { VirtualST7789 } from "../../packages/hal-sim/src/devices/st7789.ts";
import { MockHal, createBoard } from "./mock-hal.ts";

const { i2c0, spi0, pins } = createBoard(new MockHal().hal, 2);
const wiring = { sda: pins.GP4, scl: pins.GP5 };

test("std and its subpaths expose the same stash devices", () => {
  expect(std).toMatchObject({
    ...{ I2cDevice, SpiDevice, In, Out, HIGH, LOW, NONE, Motor },
    ...{ AS5600, GC9A01, HX711, INA226, INA3221, LD2410C, MT6701 },
  });
  expect([hal.HIGH, hal.LOW, hal.NONE]).toEqual([true, false, "none"]);
  expect([gpio.HIGH, gpio.LOW, gpio.NONE]).toEqual([true, false, "none"]);
  expect([std.HIGH, std.LOW, std.NONE]).toEqual([true, false, "none"]);
});

interface Transfer {
  readonly address: number;
  readonly tx: readonly number[];
  readonly rxLength: number;
}

/** Transfers take 1 ms and fill reads with `reply`. */
function slowI2c(mock: MockHal, reply: readonly number[] = []) {
  const transfers: Transfer[] = [];
  const load = { active: 0, peak: 0 };
  const run = async (address: number, tx: Uint8Array, rx: Uint8Array) => {
    transfers.push({ address, tx: [...tx], rxLength: rx.length });
    load.active += 1;
    load.peak = Math.max(load.peak, load.active);
    await mock.hal.clock.sleep(ms(1));
    load.active -= 1;
    rx.set(reply.slice(0, rx.length));
    return mock.i2cFault === undefined ? ok(undefined) : err(mock.i2cFault);
  };
  const none = new Uint8Array();
  const hal: Hal = {
    ...mock.hal,
    i2c: {
      ...mock.hal.i2c,
      write: async (_, address, data) => run(address, data, none),
      read: async (_, address, into) => run(address, none, into),
      writeRead: async (_, address, data, into) => run(address, data, into),
    },
  };
  return { hal, transfers, load };
}

test("I2cDevice runs overlapping transfers in call order on copies of the data", async () => {
  const mock = new MockHal();
  const { hal, transfers, load } = slowI2c(mock, [9, 8, 7, 6]);
  const device = new I2cDevice(i2c0, { ...wiring, address: 0x23, bufferSize: 4 });
  device.attachHal(hal);
  expect(mock.i2cConfigs).toEqual([{ ...wiring, frequency: hz(100_000) }]);
  const out = [0x10, 0x20, 0x30];
  const all = [0, 0, 0, 0];
  const two = [0, 0];
  const results = Promise.all([
    device.write(out),
    device.read(all),
    device.writeRead([0x10], two),
    device.readReg(0x0f),
    device.writeReg(0x20, 0x7f),
  ]);
  out.fill(0);
  await mock.advance(5);
  expect(await results).toEqual([
    ok(undefined),
    ok(undefined),
    ok(undefined),
    ok(9),
    ok(undefined),
  ]);
  expect([all, two]).toEqual([
    [9, 8, 7, 6],
    [9, 8],
  ]);
  expect(transfers).toEqual([
    { address: 0x23, tx: [0x10, 0x20, 0x30], rxLength: 0 },
    { address: 0x23, tx: [], rxLength: 4 },
    { address: 0x23, tx: [0x10], rxLength: 2 },
    { address: 0x23, tx: [0x0f], rxLength: 1 },
    { address: 0x23, tx: [0x20, 0x7f], rxLength: 0 },
  ]);
  expect(load.peak).toBe(1);
});

test("I2cDevice bounds both directions and keeps empty transfers off the bus", async () => {
  const { hal, transfers } = slowI2c(new MockHal());
  const device = new I2cDevice(i2c0, { ...wiring, address: 0x23 });
  device.attachHal(hal);
  const large = Array.from({ length: 33 }, () => 0);
  expect(await device.write(large)).toEqual(err("buffer_overflow"));
  expect(await device.read(large)).toEqual(err("buffer_overflow"));
  expect(await device.writeRead([1], large)).toEqual(err("buffer_overflow"));
  expect(await device.write([])).toEqual(ok(undefined));
  expect(await device.read([])).toEqual(ok(undefined));
  expect(await device.writeRead([], [])).toEqual(ok(undefined));
  expect(transfers).toBeEmpty();
});

test("I2cDevice passes bus errors on, leaves the output alone and recovers", async () => {
  const mock = new MockHal();
  const device = new I2cDevice(i2c0, { ...wiring, address: 0x23 });
  const out = [1, 2];
  expect(await device.read(out)).toEqual(err("bus_error"));
  device.attachHal(slowI2c(mock, [9, 9]).hal);
  mock.i2cFault = "nack";
  const failed = Promise.all([device.read(out), device.readReg(0)]);
  await mock.advance(2);
  expect(await failed).toEqual([err("nack"), err("nack")]);
  expect(out).toEqual([1, 2]);
  mock.i2cFault = undefined;
  const read = device.read(out);
  await mock.advance(1);
  expect(await read).toEqual(ok(undefined));
  expect(out).toEqual([9, 9]);
});

test("Detaching an I2cDevice fails running and queued transfers", async () => {
  const mock = new MockHal();
  const { hal, transfers } = slowI2c(mock, [9]);
  const device = new I2cDevice(i2c0, { ...wiring, address: 0x23 });
  device.attachHal(hal);
  const out = [0];
  const pending = Promise.all([device.read(out), device.write([1])]);
  await mock.advance(0);
  device.detachHal();
  device.attachHal(hal);
  await mock.advance(1);
  expect(await pending).toEqual([err("bus_error"), err("bus_error")]);
  expect(out).toEqual([0]);
  expect(transfers).toHaveLength(1);
});

test("SpiDevice defaults to mode 0 at 1 MHz and takes any GPIO as chip select", () => {
  const mock = new MockHal();
  const bus = { sck: pins.GP2, mosi: pins.GP3 };
  new SpiDevice(spi0, bus).attachHal(mock.hal);
  new SpiDevice(spi0, { ...bus, cs: pins.GP15, mode: 3, frequencyHz: 8e6 }).attachHal(mock.hal);
  expect(mock.spiConfigs).toMatchObject([
    { ...bus, frequency: hz(1_000_000), mode: 0 },
    { ...bus, frequency: hz(8_000_000), mode: 3, cs: { id: 15 } },
  ]);
  expect(mock.spiConfigs[0]).not.toHaveProperty("cs");
});

test("SpiDevice exchanges the shorter length, bounds it and keeps empty transfers off the bus", async () => {
  const mock = new MockHal();
  const sent: number[][] = [];
  const device = new SpiDevice(spi0, { sck: pins.GP2, mosi: pins.GP3, bufferSize: 4 });
  expect(await device.write([1])).toEqual(err("timeout"));
  device.attachHal({
    ...mock.hal,
    spi: {
      ...mock.hal.spi,
      transfer: async (_, data, into) => {
        sent.push([...data]);
        into.set(data.map((byte) => byte ^ 0xff));
        return ok(undefined);
      },
    },
  });
  const rx = [0, 0, 0];
  expect(await device.transfer([1, 2, 3, 4, 5], rx)).toEqual(ok(undefined));
  expect(rx).toEqual([0xfe, 0xfd, 0xfc]);
  expect(await device.transfer([1], rx)).toEqual(ok(undefined));
  expect(rx).toEqual([0xfe, 0xfd, 0xfc]);
  expect(sent).toEqual([[1, 2, 3], [1]]);
  const large = [1, 2, 3, 4, 5];
  expect(await device.write(large)).toEqual(err("buffer_overflow"));
  expect(await device.transfer(large, [...large])).toEqual(err("buffer_overflow"));
  expect(await device.write([])).toEqual(ok(undefined));
  expect(await device.transfer(large, [])).toEqual(ok(undefined));
  expect(mock.spiWrites).toBeEmpty();
  expect(await device.write([7, 8])).toEqual(ok(undefined));
  expect(mock.spiWrites.map(({ data }) => data)).toEqual([[7, 8]]);
  mock.spiFault = "overrun";
  expect(await device.write([7])).toEqual(err("overrun"));
});

test("Out starts at its initial level and tracks what it writes", () => {
  const mock = new MockHal();
  const relay = new Out(pins.GP6, HIGH);
  relay.attachHal(mock.hal);
  expect(mock.gpioModes.get(6)).toBe("output");
  const levels = () => [mock.level(pins.GP6), relay.value()];
  expect(levels()).toEqual([HIGH, HIGH]);
  relay.low();
  expect(levels()).toEqual([LOW, LOW]);
  relay.toggle();
  expect(levels()).toEqual([HIGH, HIGH]);
  relay.write(LOW);
  expect(levels()).toEqual([LOW, LOW]);
  relay.write(HIGH);
  expect(levels()).toEqual([HIGH, HIGH]);
  relay.low();
  relay.high();
  expect(levels()).toEqual([HIGH, HIGH]);
  const explicitLow = new Out(pins.GP7, LOW);
  explicitLow.attachHal(mock.hal);
  expect([mock.level(pins.GP7), explicitLow.value()]).toEqual([LOW, LOW]);
  const defaulted = new Out(pins.GP8);
  defaulted.attachHal(mock.hal);
  expect([mock.level(pins.GP8), defaulted.value()]).toEqual([LOW, LOW]);
});

test("In maps pull polarity, reports active() and every edge until detached", async () => {
  const mock = new MockHal();
  const activeLow = new In(pins.GP6, HIGH);
  const activeHigh = new In(pins.GP7, LOW);
  const floating = new In(pins.GP8, NONE);
  const events: unknown[] = [];
  activeLow.change.subscribe((level) => void events.push(level));
  activeLow.rise.subscribe(() => void events.push("rise"));
  activeLow.fall.subscribe(() => void events.push("fall"));
  expect([activeLow.read(), activeLow.active()]).toEqual([false, false]);
  expect([activeHigh.read(), activeHigh.active()]).toEqual([false, false]);
  expect([floating.read(), floating.active()]).toEqual([false, false]);
  activeLow.attachHal(mock.hal);
  activeHigh.attachHal(mock.hal);
  floating.attachHal(mock.hal);
  expect([mock.gpioPulls.get(6), mock.gpioPulls.get(7), mock.gpioPulls.get(8)]).toEqual([
    "up",
    "down",
    "none",
  ]);
  expect([activeLow.read(), activeLow.active()]).toEqual([HIGH, false]);
  expect([activeHigh.read(), activeHigh.active()]).toEqual([LOW, false]);
  expect([floating.read(), floating.active()]).toEqual([LOW, false]);
  await mock.drive(pins.GP6, LOW);
  expect([activeLow.read(), activeLow.active()]).toEqual([LOW, true]);
  await mock.drive(pins.GP6, HIGH);
  expect([activeLow.read(), activeLow.active()]).toEqual([HIGH, false]);
  expect(events).toEqual([LOW, "fall", HIGH, "rise"]);
  await mock.drive(pins.GP7, HIGH);
  expect([activeHigh.read(), activeHigh.active()]).toEqual([HIGH, true]);
  await mock.drive(pins.GP7, LOW);
  expect([activeHigh.read(), activeHigh.active()]).toEqual([LOW, false]);
  await mock.drive(pins.GP8, HIGH);
  expect([floating.read(), floating.active()]).toEqual([HIGH, true]);
  activeLow.detachHal();
  expect([activeLow.read(), activeLow.active()]).toEqual([false, false]);
  await mock.drive(pins.GP6, LOW);
  expect(events).toHaveLength(4);
});

test("Motor puts the duty on IN1 or IN2 without a PWM pin", () => {
  const mock = new MockHal();
  const motor = new Motor({ in1: pins.GP4, in2: pins.GP5, pwmFrequency: hz(20_000) });
  const duties = () => [mock.pwmDuties.get(4), mock.pwmDuties.get(5)];
  motor.attachHal(mock.hal);
  expect([...mock.pwmFrequencies]).toEqual([
    [4, 20_000],
    [5, 20_000],
  ]);
  expect(mock.gpioModes.size).toBe(0);
  expect(duties()).toEqual([0, 0]);
  motor.drive(0.25);
  expect(duties()).toEqual([0.25, 0]);
  motor.drive(-2);
  expect(duties()).toEqual([0, 1]);
  motor.drive(Number.NaN);
  expect(duties()).toEqual([0, 0]);
  motor.brake();
  expect(duties()).toEqual([1, 1]);
  motor.coast();
  expect(duties()).toEqual([0, 0]);
  motor.detachHal();
  expect(mock.pwmFrequencies.size).toBe(0);
  const inverted = new Motor({ in1: pins.GP4, in2: pins.GP5, inverted: true });
  inverted.attachHal(mock.hal);
  inverted.drive(0.5);
  expect(duties()).toEqual([0, 0.5]);
});

test("Motor coasts on NaN with a PWM pin too", () => {
  const mock = new MockHal();
  const motor = new Motor(pins.GP4, { in1: pins.GP6, in2: pins.GP7 });
  motor.attachHal(mock.hal);
  motor.drive(1);
  motor.drive(Number.NaN);
  expect([mock.level(pins.GP6), mock.level(pins.GP7), mock.pwmDuties.get(4)]).toEqual([
    false,
    false,
    0,
  ]);
});

test("Motor stops on its previous HAL when it moves to another one", () => {
  const [previous, next] = [new MockHal(), new MockHal()];
  const motor = new Motor({ in1: pins.GP4, in2: pins.GP5 });
  motor.attachHal(previous.hal);
  motor.drive(1);
  motor.attachHal(next.hal);
  expect(previous.pwmFrequencies.size).toBe(0);
  motor.drive(0.5);
  expect(previous.pwmDuties.size).toBe(0);
  expect([next.pwmDuties.get(4), next.pwmDuties.get(5)]).toEqual([0.5, 0]);
});

test("Motor stops IN1 and stays detached when IN2 gets no PWM", () => {
  const mock = new MockHal();
  const { pwm } = mock.hal;
  const motor = new Motor({ in1: pins.GP4, in2: pins.GP5 });
  const configure: typeof pwm.configure = (pin, frequency) => {
    if (pin.id === pins.GP5.id) {
      throw new RangeError("no free slice");
    }
    pwm.configure(pin, frequency);
  };
  expect(() => motor.attachHal({ ...mock.hal, pwm: { ...pwm, configure } })).toThrow(RangeError);
  expect(mock.pwmFrequencies.size).toBe(0);
  motor.drive(1);
  expect(mock.pwmDuties.size).toBe(0);
});

test("Pins without the needed capability are rejected", () => {
  // @ts-expect-error GP6 has no pwm capability
  expect(new Motor({ in1: pins.GP6, in2: pins.GP5 })).toBeInstanceOf(Motor);
  // @ts-expect-error GP6 has no spi_miso capability
  const spi = new SpiDevice(spi0, { sck: pins.GP2, mosi: pins.GP3, miso: pins.GP6 });
  expect(spi).toBeInstanceOf(SpiDevice);
});

async function oledInit(width: number, height: number): Promise<number[] | undefined> {
  const mock = new MockHal();
  const oled = new SSD1306(i2c0, { ...wiring, width, height });
  oled.attachHal(mock.hal);
  expect(await oled.init()).toEqual(ok(undefined));
  return mock.i2cWrites[0]?.data;
}

test("SSD1306 turns on the internal IREF of the 72x40 glass only", async () => {
  const init = (rows: number, ...iref: number[]) => [
    ...[0, 0xae, 0xd5, 0x80, 0xa8, rows, 0xd3, 0, 0x40, 0x8d, 0x14, 0x20, 0, 0xa1, 0xc8, 0xda],
    ...[0x12, 0x81, 0xcf, 0xd9, 0xf1, 0xdb, 0x40, 0xa4, 0xa6, 0x2e, ...iref, 0xaf],
  ];
  expect(await oledInit(72, 40)).toEqual(init(39, 0xad, 0x30));
  expect(await oledInit(128, 64)).toEqual(init(63));
});

const lcdWiring = { sck: pins.GP2, mosi: pins.GP3, cs: pins.GP5, dc: pins.GP6, rst: pins.GP7 };

/** Commands have bit 8 set, their data has not. */
function wire(mock: MockHal): number[] {
  return mock.spiWrites.flatMap(({ data, levels }) =>
    data.map((byte) => (levels.get(pins.GP6.id) === true ? byte : 0x1_00 | byte)),
  );
}

test("GC9A01 resets the panel, sends the vendor's sequence and waits for it to wake", async () => {
  const mock = new MockHal();
  const lcd = new GC9A01(spi0, lcdWiring);
  lcd.attachHal(mock.hal);
  const { sck, mosi, cs } = lcdWiring;
  expect(mock.spiConfigs).toEqual([{ sck, mosi, cs, frequency: hz(40_000_000), mode: 0 }]);
  let done: Result<void, string> | undefined;
  const init = lcd.init().then((result) => (done = result));
  await mock.advance(9);
  expect(mock.level(pins.GP7)).toBe(false);
  await mock.advance(1);
  expect(mock.level(pins.GP7)).toBe(true);
  await mock.advance(119);
  expect(mock.spiWrites).toBeEmpty();
  await mock.advance(1);
  const bytes = wire(mock);
  expect(bytes.slice(0, 9)).toEqual([0x1ef, 0x1eb, 0x14, 0x1fe, 0x1ef, 0x1eb, 0x14, 0x184, 0x40]);
  expect(bytes.slice(-7)).toEqual([0x198, 0x3e, 7, 0x135, 0, 0x121, 0x111]);
  const argumentsOf = (code: number) => {
    const start = bytes.indexOf(0x1_00 | code) + 1;
    return bytes.slice(
      start,
      bytes.findIndex((byte, index) => index >= start && byte > 0xff),
    );
  };
  expect(argumentsOf(0x36)).toEqual([0x48]);
  expect(argumentsOf(0x3a)).toEqual([0x05]);
  expect(argumentsOf(0xf1)).toEqual([0x43, 0x70, 0x72, 0x36, 0x37, 0x6f]);
  expect(argumentsOf(0x62)).toHaveLength(12);
  expect(argumentsOf(0x67)).toEqual([0, 0x3c, 0, 0, 0, 1, 0x54, 0x10, 0x32, 0x98]);
  await mock.advance(120);
  expect(wire(mock).at(-1)).toBe(0x129);
  expect(done).toBeUndefined();
  await mock.advance(20);
  await init;
  expect(done).toEqual(ok(undefined));
});

test.each([5, 50])("GC9A01 leaves the panel alone when detached %p ms into init", async (atMs) => {
  const mock = new MockHal();
  const lcd = new GC9A01(spi0, lcdWiring);
  lcd.attachHal(mock.hal);
  const init = lcd.init();
  await mock.advance(atMs);
  lcd.detachHal();
  const level = mock.level(pins.GP7);
  await mock.advance(200);
  expect(await init).toEqual(err("timeout"));
  expect(mock.level(pins.GP7)).toBe(level);
  expect(mock.spiWrites).toBeEmpty();
});

test.each([0, -1, 1.5, Number.NaN, Infinity])("GC9A01 rejects a canvas side of %p", (side) => {
  expect(() => new GC9A01(spi0, { ...lcdWiring, width: side })).toThrow(RangeError);
  expect(() => new GC9A01(spi0, { ...lcdWiring, height: side })).toThrow(RangeError);
});

test("GC9A01 flushes overlapping frames one after the other in chunks of 16 rows", async () => {
  const mock = new MockHal();
  const lcd = new GC9A01(spi0, { ...lcdWiring, width: 3, height: 20 });
  expect(await lcd.flush()).toEqual(err("timeout"));
  lcd.attachHal(mock.hal);
  lcd.canvas.raw().set(Array.from({ length: 120 }, (_, index) => index));
  expect(await Promise.all([lcd.flush(), lcd.flush()])).toEqual([ok(undefined), ok(undefined)]);
  const frame = [0x12a, 0, 0, 0, 2, 0x12b, 0, 0, 0, 19, 0x12c, ...lcd.canvas.raw()];
  expect(wire(mock)).toEqual([...frame, ...frame]);
  expect(mock.spiWrites.slice(5, 7).map(({ data }) => data.length)).toEqual([96, 24]);
  mock.spiFault = "overrun";
  expect(await lcd.flush()).toEqual(err("overrun"));
});

test("GC9A01 and SpiDevice take turns on a shared bus with their own chip selects", async () => {
  const { board, sim } = createSimBoard("pico");
  const bus = { sck: sim.pin("GP18"), mosi: sim.pin("GP19") };
  const [cs, dc] = [sim.pin("GP17"), sim.pin("GP20")];
  const lcd = new GC9A01(board.spi0, { ...bus, cs, dc });
  const raw = new SpiDevice(board.spi0, { ...bus, cs: sim.pin("GP13") });
  const received: number[] = [];
  sim.attachSpi(0, new VirtualGC9A01({ dcPinId: dc.id }), cs.id);
  const other = { kind: "other", transfer: (data: Uint8Array) => void received.push(...data) };
  sim.attachSpi(0, other, sim.pin("GP13").id);
  lcd.attachHal(board.hal);
  raw.attachHal(board.hal);
  const init = lcd.init();
  await sim.advance(150);
  expect(await init).toEqual(ok(undefined));
  lcd.canvas.pixel(239, 239, 0x12_34);
  const results = await Promise.all([lcd.flush(), raw.write([1, 2]), raw.write([3])]);
  expect(results).toEqual([ok(undefined), ok(undefined), ok(undefined)]);
  const display = sim.snapshot().displays.find(({ displayOn }) => displayOn);
  expect(display).toMatchObject({ kind: "gc9a01", width: 240, height: 240 });
  expect(display?.pixels.slice(-4)).toEqual([0, 0, 0x12, 0x34]);
  expect(received).toEqual([1, 2, 3]);
  sim.dispose();
});

test("ST7789 and SpiDevice on a shared bus each reach their own chip select", async () => {
  const { board, sim } = createSimBoard("pico");
  const bus = { sck: sim.pin("GP18"), mosi: sim.pin("GP19") };
  const [cs, dc, otherCs] = [sim.pin("GP17"), sim.pin("GP20"), sim.pin("GP13")];
  const lcd = new ST7789(board.spi0, { ...bus, cs, dc, width: 2, height: 2 });
  const raw = new SpiDevice(board.spi0, { ...bus, cs: otherCs });
  const received: number[] = [];
  sim.attachSpi(0, new VirtualST7789({ dcPinId: dc.id, width: 2, height: 2 }), cs.id);
  const other = { kind: "other", transfer: (data: Uint8Array) => void received.push(...data) };
  sim.attachSpi(0, other, otherCs.id);
  lcd.attachHal(board.hal);
  raw.attachHal(board.hal);
  const init = lcd.init();
  await sim.advance(200);
  expect(await init).toEqual(ok(undefined));
  lcd.canvas.pixel(1, 1, 0x12_34);
  const results = await Promise.all([lcd.flush(), raw.write([1, 2]), raw.write([3])]);
  expect(results).toEqual([ok(undefined), ok(undefined), ok(undefined)]);
  const [display] = sim.snapshot().displays;
  expect(display).toMatchObject({ kind: "st7789", displayOn: true });
  expect(display?.pixels.slice(-4)).toEqual([0, 0, 0x12, 0x34]);
  expect(received).toEqual([1, 2, 3]);
  sim.dispose();
});

function attachI2c(device: VirtualI2cDevice) {
  const { board, sim } = createSimBoard("pico");
  sim.attachI2c(0, device);
  const options = { sda: sim.pin("GP4"), scl: sim.pin("GP5"), address: device.address };
  return { board, sim, options };
}

test("INA226 configures the chip once and waits 4 ms for its first conversion", async () => {
  const mock = new MockHal();
  const monitor = new INA226(i2c0, { ...wiring, address: 0x44 });
  monitor.attachHal(mock.hal);
  mock.i2cFault = "nack";
  expect(await monitor.read()).toEqual(err("nack"));
  mock.i2cFault = undefined;
  const reads = Promise.all([monitor.read(), monitor.read()]);
  await mock.advance(3.9);
  expect(await Promise.race([reads, Promise.resolve("waiting")])).toBe("waiting");
  await mock.advance(0.1);
  expect((await reads).every(({ ok: isRead }) => isRead)).toBe(true);
  expect((await monitor.read()).ok).toBe(true);
  expect(mock.i2cWrites).toEqual([{ address: 0x44, data: [0, 0x41, 0x27] }]);
});

test("INA226 wakes an INA231 and reads signed current and power", async () => {
  const sensor = new VirtualINA226({ address: 0x44, chip: "ina231", shuntOhms: 0.002 });
  const { board, sim, options } = attachI2c(sensor);
  sensor.setPower(12, -1.25);
  const monitor = new INA226(board.i2c0, { ...options, shuntOhms: 0.002 });
  monitor.attachHal(board.hal);
  const read = monitor.read();
  await sim.advance(4);
  const reading = await read;
  expect(reading.ok && reading.value.shuntVolts).toBeCloseTo(-0.0025, 6);
  expect(reading.ok && reading.value.busVolts).toBeCloseTo(12, 6);
  expect(reading.ok && reading.value.currentAmps).toBeCloseTo(-1.25, 6);
  expect(reading.ok && reading.value.powerWatts).toBeCloseTo(-15, 6);
  monitor.detachHal();
  expect(await monitor.read()).toEqual(err("bus_error"));
  sim.dispose();
});

test("Detaching during the first conversion leaves the next session unconfigured", async () => {
  const mock = new MockHal();
  const monitor = new INA226(i2c0, wiring);
  monitor.attachHal(mock.hal);
  const stale = monitor.read();
  await mock.advance(1);
  monitor.detachHal();
  monitor.attachHal(mock.hal);
  await mock.advance(3);
  expect(await stale).toEqual(err("bus_error"));
  const fresh = monitor.read();
  await mock.advance(4);
  expect((await fresh).ok).toBe(true);
  expect(mock.i2cWrites).toHaveLength(2);
});

test.each([
  ["INA226", INA226],
  ["INA3221", INA3221],
] as const)("A stale %s read leaves the next session configured", async (_, Chip) => {
  const [previous, next] = [new MockHal(), new MockHal()];
  const monitor = new Chip(i2c0, wiring);
  monitor.attachHal(previous.hal);
  const stale = monitor.read(1);
  await previous.advance(1);
  monitor.attachHal(next.hal);
  const fresh = monitor.read(1);
  await next.advance(9);
  expect((await fresh).ok).toBe(true);
  await previous.advance(9);
  expect(await stale).toEqual(err("bus_error"));
  const again = monitor.read(1);
  await next.advance(9);
  expect((await again).ok).toBe(true);
  expect(next.i2cWrites).toHaveLength(1);
});

test.each([0, -0.1, Number.NaN, Infinity])(
  "A %p ohm shunt reads volts but no amps",
  async (ohms) => {
    const mock = new MockHal();
    mock.i2cRegisters.set([0x25, 0x80], 2);
    mock.i2cRegisters.set([0x2e, 0xe0], 4);
    const single = new INA226(i2c0, { ...wiring, shuntOhms: ohms });
    const triple = new INA3221(i2c0, { ...wiring, shunt2Ohms: ohms });
    single.attachHal(mock.hal);
    triple.attachHal(mock.hal);
    const reads = Promise.all([single.read(), triple.read(2)]);
    await mock.advance(9);
    for (const reading of await reads) {
      expect(reading).toMatchObject({ ok: true, value: { currentAmps: 0, powerWatts: 0 } });
      expect(reading.ok && reading.value.busVolts).toBeGreaterThan(1);
    }
  },
);

test("INA3221 reads each channel with its own shunt after a single 9 ms setup", async () => {
  const sensor = new VirtualINA3221({ address: 0x41, shuntOhms: [0.1, 0.05, 0.01] });
  const { board, sim, options } = attachI2c(sensor);
  sensor.setChannel(1, { busVolts: 5, currentAmps: 0.4 });
  sensor.setChannel(2, { busVolts: 3.304, currentAmps: 1.2 });
  sensor.setChannel(3, { busVolts: 12, currentAmps: -0.4 });
  sensor.write(Uint8Array.of(0, 0, 0));
  const monitor = new INA3221(board.i2c0, { ...options, shunt2Ohms: 0.05, shunt3Ohms: 0.01 });
  monitor.attachHal(board.hal);
  // @ts-expect-error channels start at 1
  expect(await monitor.read(0)).toEqual(err("invalid_channel"));
  // @ts-expect-error there are three channels
  expect(await monitor.read(4)).toEqual(err("invalid_channel"));
  const reads = Promise.all([monitor.read(1), monitor.read(2), monitor.read(3)]);
  await sim.advance(8);
  expect(await Promise.race([reads, Promise.resolve("waiting")])).toBe("waiting");
  await sim.advance(1);
  const expected = [
    [5, 0.04, 0.4],
    [3.304, 0.06, 1.2],
    [12, -0.004, -0.4],
  ] as const;
  for (const [index, reading] of (await reads).entries()) {
    const [busVolts = 0, shuntVolts = 0, currentAmps = 0] = expected[index] ?? [];
    expect(reading.ok && reading.value.busVolts).toBeCloseTo(busVolts, 6);
    expect(reading.ok && reading.value.shuntVolts).toBeCloseTo(shuntVolts, 6);
    expect(reading.ok && reading.value.currentAmps).toBeCloseTo(currentAmps, 6);
    expect(reading.ok && reading.value.powerWatts).toBeCloseTo(busVolts * currentAmps, 6);
  }
  sim.dispose();
});

test("MT6701 reads the 14-bit angle in one transfer", async () => {
  const sensor = new VirtualMT6701();
  const { board, sim, options } = attachI2c(sensor);
  const { sda, scl } = options;
  const knob = new MT6701(board.i2c0, { sda, scl });
  expect(await knob.read()).toEqual(err("bus_error"));
  knob.attachHal(board.hal);
  sensor.setAngleDegrees(180.022);
  expect(await knob.read()).toEqual(ok({ raw: 8193, degrees: 180.02197265625 }));
  sensor.setAngleDegrees(-360 / 16_384);
  expect(await knob.read()).toEqual(ok({ raw: 16_383, degrees: 359.97802734375 }));
  sim.dispose();
  const mock = new MockHal();
  mock.i2cRegisters.set([0x80, 0x07], 3);
  knob.attachHal(mock.hal);
  expect(await knob.read()).toMatchObject({ value: { raw: 8193 } });
  mock.i2cFault = "timeout";
  expect(await knob.read()).toEqual(err("timeout"));
});

test("AS5600 reads the magnet flags with the 12-bit angle", async () => {
  const sensor = new VirtualAS5600();
  const { board, sim, options } = attachI2c(sensor);
  const { sda, scl } = options;
  const joint = new AS5600(board.i2c0, { sda, scl });
  joint.attachHal(board.hal);
  sensor.setAngleDegrees(270);
  sensor.setMagnetStatus({ tooWeak: true });
  const weak = { magnetDetected: true, magnetTooWeak: true, magnetTooStrong: false };
  expect(await joint.read()).toEqual(ok({ raw: 3072, degrees: 270, ...weak }));
  sensor.setMagnetStatus({ detected: false, tooWeak: false, tooStrong: true });
  const strong = { magnetDetected: false, magnetTooWeak: false, magnetTooStrong: true };
  expect(await joint.read()).toEqual(ok({ raw: 3072, degrees: 270, ...strong }));
  sim.dispose();
  const mock = new MockHal();
  mock.i2cRegisters.set([0x30, 0xfc, 0x00], 0x0b);
  joint.attachHal(mock.hal);
  expect(await joint.read()).toEqual(ok({ raw: 3072, degrees: 270, ...weak }));
  const pending = joint.read();
  joint.detachHal();
  expect(await pending).toEqual(err("bus_error"));
});

function wireScale(options?: Hx711Options) {
  const { board, sim } = createSimBoard("pico");
  const [dout, sck] = [sim.pin("GP11"), sim.pin("GP10")];
  const chip = new VirtualHX711();
  const later = async (delayUs: number, fire: () => void) => {
    await board.hal.clock.sleep(us(delayUs));
    fire();
  };
  sim.subscribe((event) => {
    if (event.type === "pin_change" && event.pinId === sck.id) {
      chip.clock(event.level);
    }
  });
  const scale = new HX711(dout, sck, options);
  scale.attachHal(board.hal);
  chip.connect({
    schedule: (delayUs, fire) => void later(delayUs, fire),
    setDout: (high) => sim.setPin(dout, high),
  });
  const settle = async <T>(reading: Promise<T>, durationMs: number) => {
    await sim.advance(durationMs);
    return reading;
  };
  return { sim, chip, scale, settle };
}

test.each([-8_388_608, 8_388_607, -1, 1])("HX711 shifts out the signed sample %p", async (raw) => {
  const { sim, chip, scale, settle } = wireScale();
  chip.setRawValue(raw);
  expect(await settle(scale.readRaw(), 410)).toEqual(ok(raw));
  expect(await settle(scale.readRaw(), 110)).toEqual(ok(raw));
  expect(chip.snapshot().gain).toBe(128);
  sim.dispose();
});

test("HX711 tares, scales and ignores scales it cannot divide by", async () => {
  const { sim, chip, scale, settle } = wireScale({ scale: 0, offset: 7 });
  chip.setRawValue(100);
  expect(await settle(scale.read(), 410)).toEqual(ok(93));
  const tare = scale.tare(2);
  await sim.advance(110);
  chip.setRawValue(201);
  expect(await settle(tare, 110)).toEqual(ok(undefined));
  chip.setRawValue(250);
  scale.setScale(-2);
  expect(await settle(scale.read(), 110)).toEqual(ok(-50));
  for (const ignored of [0, Number.NaN, Infinity]) {
    scale.setScale(ignored);
  }
  scale.setOffset(-10);
  expect(await settle(scale.read(), 110)).toEqual(ok(-130));
  sim.dispose();
});

test.each([64, 32] as const)("HX711 drops the conversion before gain %p", async (gain) => {
  const { sim, chip, scale, settle } = wireScale({ gain });
  chip.setRawValue(11);
  const first = scale.readRaw();
  await sim.advance(405);
  chip.setRawValue(22);
  expect(await settle(first, 410)).toEqual(ok(22));
  expect(chip.snapshot().gain).toBe(gain);
  chip.setRawValue(33);
  expect(await settle(scale.readRaw(), 110)).toEqual(ok(33));
  sim.dispose();
});

test("HX711 finishes overlapping operations in call order", async () => {
  const { sim, chip, scale, settle } = wireScale({ gain: 64 });
  chip.setRawValue(100);
  const operations = Promise.all([scale.readRaw(), scale.tare(2), scale.read()]);
  await sim.advance(1020);
  chip.setRawValue(150);
  expect(await settle(operations, 110)).toEqual([ok(100), ok(undefined), ok(50)]);
  sim.dispose();
});

/** Always has the sample -1 ready. */
function readyScale(mock: MockHal): Hal {
  let pulses = 0;
  const { gpio } = mock.hal;
  return {
    ...mock.hal,
    gpio: {
      ...gpio,
      read: () => pulses % 25 !== 0,
      write: (_, high) => {
        pulses += Number(high);
      },
    },
  };
}

test("HX711 drops a tare that a new session overtakes", async () => {
  const hal = readyScale(new MockHal());
  const scale = new HX711(pins.GP6, pins.GP7);
  scale.attachHal(hal);
  const stale = scale.tare(3);
  scale.detachHal();
  scale.attachHal(hal);
  expect(await stale).toEqual(err("timeout"));
  expect(await scale.read()).toEqual(ok(-1));
});

test("HX711 times out after 500 ms without a chip and fails when detached", async () => {
  const mock = new MockHal();
  const scale = new HX711(pins.GP6, pins.GP7);
  expect(await scale.readRaw()).toEqual(err("timeout"));
  scale.attachHal(mock.hal);
  expect([mock.gpioModes.get(6), mock.gpioModes.get(7)]).toEqual(["input", "output"]);
  const missing = scale.tare();
  await mock.advance(499);
  expect(await Promise.race([missing, Promise.resolve("waiting")])).toBe("waiting");
  await mock.advance(1);
  expect(await missing).toEqual(err("timeout"));
  const detached = scale.read();
  scale.detachHal();
  await mock.advance(5);
  expect(await detached).toEqual(err("timeout"));
});

function wireRadar() {
  const { board, sim } = createSimBoard("pico");
  const radar = new LD2410C(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1") });
  radar.attachHal(board.hal);
  const feed = (...bytes: readonly number[]) => sim.injectUartRx(0, Uint8Array.from(bytes));
  return { board, sim, radar, feed };
}

const HEADER = [0xf4, 0xf3, 0xf2, 0xf1];
const FOOTER = [0x55, 0, 0xf8, 0xf7, 0xf6, 0xf5];

function frameAt(movingDistanceCm: number): readonly number[] {
  const radar = new VirtualLD2410C();
  radar.setTarget({ targetState: 1, movingDistanceCm });
  return [...radar.frame()];
}

test.each([false, true])("LD2410C decodes frames with engineering = %p", async (engineering) => {
  const { sim, radar, feed } = wireRadar();
  const chip = new VirtualLD2410C({ engineering });
  const target = {
    targetState: 3,
    movingDistanceCm: 300,
    movingEnergy: 80,
    stationaryDistanceCm: 400,
    stationaryEnergy: 45,
    detectionDistanceCm: 301,
  } as const;
  chip.setTarget(target);
  feed(...chip.frame());
  expect(await radar.read()).toEqual(ok(target));
  sim.dispose();
});

test("LD2410C joins split frames and hands them to overlapping reads in order", async () => {
  const { sim, radar, feed } = wireRadar();
  const first = radar.read();
  const second = radar.read();
  const frame = frameAt(300);
  feed(0x13, 0xf4, ...frame.slice(0, 5));
  await sim.advance(1);
  feed(...frame.slice(5, 20));
  await sim.advance(1);
  expect(await Promise.race([first, Promise.resolve("waiting")])).toBe("waiting");
  feed(...frame.slice(20));
  expect(await first).toMatchObject({ value: { movingDistanceCm: 300 } });
  feed(...frameAt(150));
  expect(await second).toMatchObject({ value: { movingDistanceCm: 150 } });
  sim.dispose();
});

test("LD2410C resyncs after malformed frames and resolves with the newest one", async () => {
  const { sim, radar, feed } = wireRadar();
  const next = async () => {
    const reading = await radar.read();
    return reading.ok && reading.value.movingDistanceCm;
  };
  feed(...HEADER, 0xff, 0xff, ...frameAt(151));
  expect(await next()).toBe(151);
  feed(...HEADER, 30, 0, 2, 0xaa, ...frameAt(152), ...frameAt(153));
  expect(await next()).toBe(153);
  feed(...HEADER, 13, 0, 3, 0xaa, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...FOOTER, ...frameAt(154));
  expect(await next()).toBe(154);
  for (let index = 0; index < 9; index += 1) {
    feed(...frameAt(200 + index));
  }
  expect(await next()).toBe(208);
  sim.dispose();
});

const ENGINEERING_FRAME = [...new VirtualLD2410C({ engineering: true }).frame()];

test.each([
  ["cut off by a header", ENGINEERING_FRAME.slice(0, 12)],
  ["of the basic type with the engineering length", ENGINEERING_FRAME.with(6, 2)],
  ["of the engineering type with the basic length", frameAt(1).with(6, 1)],
  ["with a moving gate above 8", ENGINEERING_FRAME.with(17, 9)],
  ["with a stationary gate above 8", ENGINEERING_FRAME.with(18, 9)],
  ["without a tail", frameAt(1).with(17, 0)],
  ["without a footer", frameAt(1).with(22, 0)],
])("LD2410C skips a frame %s", async (_, malformed) => {
  const { sim, radar, feed } = wireRadar();
  const reading = radar.read();
  feed(...malformed);
  await sim.advance(1);
  expect(await Promise.race([reading, Promise.resolve("waiting")])).toBe("waiting");
  feed(...frameAt(155));
  await sim.advance(1);
  const skipped = await Promise.race([reading, Promise.resolve("waiting")]);
  expect(skipped).toMatchObject({ value: { movingDistanceCm: 155 } });
  sim.dispose();
});

test("LD2410C returns the newest frame of exactly one full buffer", async () => {
  const { sim, radar, feed } = wireRadar();
  feed(...frameAt(160), ...frameAt(161), 0, 0);
  const reading = radar.read();
  await sim.advance(1);
  const newest = await Promise.race([reading, Promise.resolve("waiting")]);
  expect(newest).toMatchObject({ value: { movingDistanceCm: 161 } });
  sim.dispose();
});

test("LD2410C reads on after an overrun and starts over after a framing error", async () => {
  const { board, sim, radar, feed } = wireRadar();
  const { uart } = board.hal;
  const faults: ("overrun" | "framing")[] = ["overrun"];
  radar.attachHal({
    ...board.hal,
    uart: {
      ...uart,
      read: async (bus, into) => {
        const fault = faults.shift();
        return fault === undefined ? uart.read(bus, into) : err(fault);
      },
    },
  });
  feed(...frameAt(100));
  expect(await radar.read()).toMatchObject({ value: { movingDistanceCm: 100 } });
  faults.push("framing");
  expect(await radar.read()).toEqual(err("framing"));
  feed(...frameAt(101));
  expect(await radar.read()).toMatchObject({ value: { movingDistanceCm: 101 } });
  sim.dispose();
});

test("Detaching an LD2410C ends waiting reads, which take nothing from the next session", async () => {
  const { board, sim, radar, feed } = wireRadar();
  const stale = Promise.all([radar.read(), radar.read()]);
  feed(...frameAt(1).slice(0, 9));
  await sim.advance(0);
  radar.detachHal();
  expect(await stale).toEqual([err("framing"), err("framing")]);
  expect(await radar.read()).toEqual(err("framing"));
  radar.attachHal(board.hal);
  const fresh = radar.read();
  await sim.advance(0);
  feed(...frameAt(2));
  expect(await fresh).toMatchObject({ value: { movingDistanceCm: 2 } });
  sim.dispose();
});

test("A detached LD2410C read leaves the bytes of the next session alone", async () => {
  const { board, sim, radar, feed } = wireRadar();
  const { uart } = board.hal;
  let isReattached = false;
  const reattach = () => {
    if (!isReattached) {
      isReattached = true;
      radar.detachHal();
      radar.attachHal(board.hal);
      feed(...frameAt(2));
    }
  };
  radar.attachHal({
    ...board.hal,
    uart: {
      ...uart,
      read: async (bus, into) => {
        const received = await uart.read(bus, into);
        queueMicrotask(reattach);
        return received;
      },
    },
  });
  feed(...frameAt(1).slice(0, 9));
  expect(await radar.read()).toEqual(err("framing"));
  const fresh = radar.read();
  await sim.advance(1);
  const reading = await Promise.race([fresh, Promise.resolve("waiting")]);
  expect(reading).toMatchObject({ value: { movingDistanceCm: 2 } });
  sim.dispose();
});
