import { expect, test } from "bun:test";

import { hz, ok, us } from "@0xp/panio/hal";
import { type SimEvent, type VirtualI2cDevice, createSimBoard } from "@0xp/panio/hal-sim";

import { VirtualAS5600 } from "../../packages/hal-sim/src/devices/as5600.ts";
import { VirtualGC9A01 } from "../../packages/hal-sim/src/devices/gc9a01.ts";
import { VirtualHX711 } from "../../packages/hal-sim/src/devices/hx711.ts";
import { VirtualINA226 } from "../../packages/hal-sim/src/devices/ina226.ts";
import { VirtualINA3221 } from "../../packages/hal-sim/src/devices/ina3221.ts";
import { VirtualLD2410C } from "../../packages/hal-sim/src/devices/ld2410c.ts";
import { VirtualMT6701 } from "../../packages/hal-sim/src/devices/mt6701.ts";

function setup() {
  const { board, sim } = createSimBoard("pico");
  const events: SimEvent[] = [];
  sim.subscribe((event) => {
    events.push(event);
  });
  const later = async (delayUs: number, fire: () => void) => {
    await board.hal.clock.sleep(us(delayUs));
    fire();
  };
  const schedule = (delayUs: number, fire: () => void) => {
    void later(delayUs, fire);
  };
  return { board, sim, events, schedule };
}

function wire(device: VirtualI2cDevice) {
  const { board, sim } = setup();
  sim.attachI2c(0, device);
  const { i2c } = board.hal;
  const read = async (register: number, length = 2) => {
    const bytes = new Uint8Array(length);
    const command = Uint8Array.of(register);
    expect(await i2c.writeRead(board.i2c0, device.address, command, bytes)).toEqual(ok(undefined));
    return [...bytes];
  };
  const readOn = async (length = 2) => {
    const bytes = new Uint8Array(length);
    expect(await i2c.read(board.i2c0, device.address, bytes)).toEqual(ok(undefined));
    return [...bytes];
  };
  const write = async (...bytes: number[]) =>
    i2c.write(board.i2c0, device.address, Uint8Array.from(bytes));
  return { read, readOn, write };
}

test("INA226 converts continuously from power-up and has chip IDs", async () => {
  const sensor = new VirtualINA226({ address: 0x44, shuntOhms: 0.002 });
  const { read, write } = wire(sensor);
  expect(await read(0x00)).toEqual([0x41, 0x27]);
  expect(await read(0xfe)).toEqual([0x54, 0x49]);
  expect(await read(0xff)).toEqual([0x22, 0x60]);
  sensor.setPower(12, -1.25);
  expect(await read(0x01)).toEqual([0xfc, 0x18]);
  expect(await read(0x02)).toEqual([0x25, 0x80]);
  expect(sensor.snapshot()).toMatchObject({ kind: "ina226", busVolts: 12, currentAmps: -1.25 });
  sensor.setShuntVolts(1);
  sensor.setBusVolts(100);
  expect(await read(0x01)).toEqual([0x7f, 0xff]);
  expect(await read(0x02)).toEqual([0x7f, 0xff]);
  await write(0x00, 0x41, 0x20);
  sensor.setBusVolts(0);
  expect(await read(0x02)).toEqual([0x7f, 0xff]);
  await write(0x00, 0x80, 0x00);
  expect(await read(0x00)).toEqual([0x41, 0x27]);
  expect(await read(0x02)).toEqual([0, 0]);
  expect(await read(0xfe)).toEqual([0x54, 0x49]);
});

test("INA226 measures the shunt voltage exactly as it was set", async () => {
  const sensor = new VirtualINA226({ shuntOhms: 0.1 });
  const { read } = wire(sensor);
  sensor.setShuntVolts(0.000_098_75);
  sensor.setBusVolts(5);
  expect(await read(0x01)).toEqual([0, 40]);
  expect(sensor.snapshot().shuntVolts).toBe(0.000_098_75);
});

test.each([0, -0.1, Number.NaN, Infinity])("A shunt of %p ohms is rejected", (ohms) => {
  expect(() => new VirtualINA226({ shuntOhms: ohms })).toThrow(RangeError);
  expect(() => new VirtualINA3221({ shuntOhms: [0.1, ohms, 0.1] })).toThrow(RangeError);
});

test.each([Number.NaN, Infinity, -Infinity])("%p is rejected and changes nothing", (value) => {
  const single = new VirtualINA226();
  const triple = new VirtualINA3221();
  const encoder = new VirtualMT6701();
  single.setPower(5, 1);
  triple.setChannel(1, { busVolts: 5, currentAmps: 1 });
  encoder.setAngleDegrees(90);
  const before = [single.state(), triple.state(), encoder.state()];
  expect(() => single.setPower(value, 1)).toThrow(RangeError);
  expect(() => single.setPower(5, value)).toThrow(RangeError);
  expect(() => triple.setChannel(1, { busVolts: value })).toThrow(RangeError);
  expect(() => triple.setChannel(1, { currentAmps: value })).toThrow(RangeError);
  expect(() => encoder.setAngleDegrees(value)).toThrow(RangeError);
  expect([single.state(), triple.state(), encoder.state()]).toEqual(before);
});

test("Values passed as undefined stay as they are", () => {
  const unset: object = { busVolts: undefined, detected: undefined };
  const triple = new VirtualINA3221();
  triple.setChannel(1, { busVolts: 5, currentAmps: 1 });
  triple.setChannel(1, { ...unset, currentAmps: 2 });
  expect(triple.state().channels[0]).toEqual({ busVolts: 5, currentAmps: 2 });
  const encoder = new VirtualAS5600();
  encoder.setMagnetStatus({ ...unset, tooWeak: true });
  expect(encoder.state().magnet).toEqual({ detected: true, tooWeak: true, tooStrong: false });
});

test("INA231 reads zero until it is configured and has no chip IDs", async () => {
  const sensor = new VirtualINA226({ chip: "ina231" });
  const { read, write } = wire(sensor);
  sensor.setPower(12, 1);
  expect(await read(0x02)).toEqual([0, 0]);
  expect(await read(0xfe)).toEqual([0, 0]);
  await write(0x00, 0x41, 0x27);
  expect(await read(0x02)).toEqual([0x25, 0x80]);
  await write(0x00, 0x80, 0x00);
  expect(await read(0x00)).toEqual([0x41, 0x20]);
  expect(await read(0x01)).toEqual([0, 0]);
  expect(await read(0x02)).toEqual([0, 0]);
});

test("INA3221 measures the enabled channels in left-aligned 13-bit words", async () => {
  const sensor = new VirtualINA3221({ address: 0x41, shuntOhms: [0.1, 0.1, 0.01] });
  const { read, write } = wire(sensor);
  expect(await read(0x00)).toEqual([0x71, 0x27]);
  expect(await read(0xff)).toEqual([0x32, 0x20]);
  sensor.setChannel(3, { busVolts: 12, currentAmps: -0.4 });
  expect(await read(0x05)).toEqual([0xfc, 0xe0]);
  expect(await read(0x06)).toEqual([0x2e, 0xe0]);
  expect(await read(0x02)).toEqual([0, 0]);
  await write(0x00, 0x41, 0x27);
  sensor.setChannel(3, { busVolts: 0 });
  sensor.setChannel(1, { busVolts: 40, currentAmps: 9 });
  expect(await read(0x06)).toEqual([0x2e, 0xe0]);
  expect(await read(0x01)).toEqual([0x7f, 0xf8]);
  expect(await read(0x02)).toEqual([0x7f, 0xf8]);
  expect(sensor.snapshot().channels[2]).toEqual({ busVolts: 0, currentAmps: -0.4 });
  expect(() => sensor.setChannel(0, {})).toThrow(RangeError);
  expect(() => sensor.setChannel(4, {})).toThrow(RangeError);
});

test("MT6701 holds the 14-bit angle in the upper bits of two registers", async () => {
  const encoder = new VirtualMT6701();
  const { read } = wire(encoder);
  encoder.setAngleDegrees(180.022);
  expect(await read(0x03)).toEqual([0x80, 0x04]);
  expect(encoder.snapshot().raw).toBe(8193);
  encoder.setAngleDegrees(-90);
  expect(await read(0x03)).toEqual([0xc0, 0x00]);
  encoder.setAngleDegrees(720);
  expect(await read(0x03)).toEqual([0, 0]);
});

test("AS5600 reports magnet flags and the 12-bit angle in one read", async () => {
  const encoder = new VirtualAS5600();
  const { read } = wire(encoder);
  encoder.setAngleDegrees(270);
  expect(await read(0x0b, 5)).toEqual([0x20, 0x0c, 0x00, 0x0c, 0x00]);
  encoder.setMagnetStatus({ tooWeak: true });
  expect(await read(0x0b, 1)).toEqual([0x30]);
  encoder.setMagnetStatus({ detected: false, tooWeak: false, tooStrong: true });
  expect(await read(0x0b, 1)).toEqual([0x08]);
  expect(encoder.snapshot()).toMatchObject({ degrees: 270, magnet: { tooStrong: true } });
});

test("AS5600 stays on an angle that its pointer was set to, MT6701 moves on", async () => {
  const encoder = new VirtualAS5600();
  const { read, readOn } = wire(encoder);
  encoder.setAngleDegrees(270);
  for (const register of [0x0c, 0x0e]) {
    expect(await read(register)).toEqual([0x0c, 0x00]);
    encoder.setAngleDegrees(90);
    expect(await readOn()).toEqual([0x04, 0x00]);
    expect(await readOn(4)).toEqual([0x04, 0x00, 0x04, 0x00]);
    encoder.setAngleDegrees(270);
  }
  expect(await read(0x0d, 1)).toEqual([0x00]);
  expect(await readOn(1)).toEqual([0x0c]);
  const other = new VirtualMT6701();
  const next = wire(other);
  other.setAngleDegrees(180.022);
  expect(await next.read(0x03)).toEqual([0x80, 0x04]);
  expect(await next.readOn()).toEqual([0, 0]);
});

function wireScale() {
  const { board, sim, schedule } = setup();
  const [sck, dout] = [sim.pin("GP10"), sim.pin("GP11")];
  const { gpio } = board.hal;
  const scale = new VirtualHX711();
  gpio.configure(sck, "output");
  gpio.configure(dout, "input");
  sim.subscribe((event) => {
    if (event.type === "pin_change" && event.pinId === sck.id) {
      scale.clock(event.level);
    }
  });
  scale.connect({ schedule, setDout: (high) => sim.setPin(dout, high) });
  const isReady = () => !gpio.read(dout);
  const read = (pulses: number) => {
    let bits = 0;
    for (let i = 0; i < pulses; i += 1) {
      gpio.write(sck, true);
      gpio.write(sck, false);
      bits = i < 24 ? (bits << 1) | Number(gpio.read(dout)) : bits;
    }
    return (bits << 8) >> 8;
  };
  return { sim, sck, gpio, scale, isReady, read };
}

test("HX711 shifts out signed samples and converts between them", async () => {
  const { sim, scale, isReady, read } = wireScale();
  scale.setRawValue(-8_388_608);
  await sim.advance(399);
  expect(isReady()).toBe(false);
  await sim.advance(2);
  expect(isReady()).toBe(true);
  expect(read(25)).toBe(-8_388_608);
  expect(isReady()).toBe(false);
  scale.setRawValue(1e9);
  await sim.advance(101);
  expect(read(25)).toBe(8_388_607);
  scale.setRawValue(-1);
  await sim.advance(101);
  scale.setRawValue(5);
  expect(read(25)).toBe(-1);
});

test("HX711 takes its gain from the pulse count and forgets it when powered down", async () => {
  const { sim, sck, gpio, scale, isReady, read } = wireScale();
  await sim.advance(401);
  read(27);
  await sim.advance(399);
  expect(isReady()).toBe(false);
  expect(scale.snapshot().gain).toBe(128);
  await sim.advance(2);
  expect(isReady()).toBe(true);
  expect(scale.snapshot().gain).toBe(64);
  read(27);
  await sim.advance(101);
  expect(isReady()).toBe(true);
  read(26);
  await sim.advance(401);
  expect(scale.snapshot().gain).toBe(32);
  gpio.write(sck, true);
  await sim.advanceUs(61);
  expect(isReady()).toBe(false);
  await sim.advance(1000);
  expect(isReady()).toBe(false);
  gpio.write(sck, false);
  await sim.advance(401);
  expect(isReady()).toBe(true);
  expect(scale.snapshot().gain).toBe(128);
});

test("LD2410C streams a frame with the target every 100 ms", async () => {
  const { board, sim, schedule } = setup();
  const radar = new VirtualLD2410C();
  radar.setTarget({ targetState: 3, movingDistanceCm: 300, movingEnergy: 80 });
  radar.setTarget({ stationaryDistanceCm: 400, stationaryEnergy: 45, detectionDistanceCm: 301 });
  board.hal.uart.configure(board.uart0, { tx: sim.pin("GP0"), rx: sim.pin("GP1"), baud: 256_000 });
  radar.connect({ schedule, send: (bytes) => sim.injectUartRx(0, bytes) });
  const into = new Uint8Array(64);
  const received = board.hal.uart.read(board.uart0, into);
  await sim.advance(101);
  expect(await received).toEqual(ok(23));
  expect(into.subarray(0, 23).toHex()).toBe("f4f3f2f10d0002aa032c015090012d2d015500f8f7f6f5");
  await sim.advance(300);
  expect(await board.hal.uart.read(board.uart0, into)).toEqual(ok(64));
});

test("LD2410C adds the energy of each gate in engineering mode", () => {
  const radar = new VirtualLD2410C({ engineering: true });
  radar.setTarget({ targetState: 1, movingEnergy: 7, stationaryEnergy: 9 });
  const frame = radar.frame();
  expect(frame.length).toBe(45);
  expect([...frame.subarray(4, 9)]).toEqual([35, 0, 0x01, 0xaa, 1]);
  expect([...frame.subarray(17, 28)]).toEqual([8, 8, 7, 7, 7, 7, 7, 7, 7, 7, 7]);
  expect([...frame.subarray(28, 45)]).toEqual([
    ...Array.from({ length: 9 }, () => 9),
    ...[0, 1, 0x55, 0, 0xf8, 0xf7, 0xf6, 0xf5],
  ]);
});

function wireDisplay() {
  const { board, sim, events } = setup();
  const { hal, spi0 } = board;
  const [sck, mosi] = [sim.pin("GP18"), sim.pin("GP19")];
  const [cs, dc] = [sim.pin("GP17"), sim.pin("GP20")];
  hal.gpio.configure(dc, "output");
  hal.spi.configure(spi0, { sck, mosi, cs, frequency: hz(40_000_000), mode: 0 });
  sim.attachSpi(0, new VirtualGC9A01({ dcPinId: dc.id }), cs.id);
  const send = async (command: number, ...chunks: readonly (readonly number[])[]) => {
    hal.gpio.write(dc, false);
    await hal.spi.write(spi0, Uint8Array.of(command));
    hal.gpio.write(dc, true);
    for (const chunk of chunks) {
      await hal.spi.write(spi0, Uint8Array.from(chunk));
    }
  };
  const display = () => sim.snapshot().displays[0];
  const frames = () => events.filter(({ type }) => type === "display_frame").length;
  return { send, display, frames };
}

test("GC9A01 is on after sleep-out and display-on", async () => {
  const { send, display } = wireDisplay();
  await send(0x11);
  expect(display()).toMatchObject({ kind: "gc9a01", width: 240, height: 240, displayOn: false });
  await send(0x29);
  expect(display()?.displayOn).toBe(true);
  await send(0x10);
  expect(display()?.displayOn).toBe(false);
});

test("GC9A01 draws a window from chunks and keeps the pixels around it", async () => {
  const { send, display, frames } = wireDisplay();
  await send(0x3a, [0x05]);
  await send(0x2a, [0, 238], [0, 239]);
  await send(0x2b, [0, 1, 0, 2]);
  await send(0x2c, [1, 2, 3], [4, 5, 6, 7]);
  expect(frames()).toBe(0);
  await send(0x2c, [1, 2, 3], [4, 5, 6, 7, 8]);
  expect(frames()).toBe(1);
  const pixels = display()?.pixels ?? [];
  expect(pixels.slice(478, 484)).toEqual([0, 0, 0, 0, 0, 0]);
  expect(pixels.slice(956, 960)).toEqual([1, 2, 3, 4]);
  expect(pixels.slice(1436, 1440)).toEqual([5, 6, 7, 8]);
  expect(pixels.filter((byte) => byte !== 0)).toHaveLength(8);
});

test("GC9A01 drops pixels until 16-bit color is selected", async () => {
  const { send, display, frames } = wireDisplay();
  await send(0x3a, [0x06]);
  await send(0x2a, [0, 0, 0, 0]);
  await send(0x2b, [0, 0, 0, 0]);
  await send(0x2c, [0xff, 0xff]);
  expect(frames()).toBe(0);
  expect(display()?.pixels.every((byte) => byte === 0)).toBe(true);
});

test("GC9A01 continues behind the last pixel with RAMWRC", async () => {
  const { send, display, frames } = wireDisplay();
  await send(0x3a, [0x05]);
  await send(0x2a, [0, 0, 0, 1]);
  await send(0x2b, [0, 0, 0, 1]);
  await send(0x2c, [1, 2, 3]);
  await send(0x00);
  await send(0x3c, [4, 5, 6]);
  expect(frames()).toBe(0);
  await send(0x3c, [7, 8]);
  expect(frames()).toBe(1);
  const pixels = display()?.pixels ?? [];
  expect(pixels.slice(0, 4)).toEqual([1, 2, 3, 4]);
  expect(pixels.slice(480, 484)).toEqual([5, 6, 7, 8]);
  await send(0x2c, [9, 9, 9, 9, 9, 9]);
  await send(0x2b, [0, 0, 0, 0]);
  await send(0x3c, [10, 11]);
  expect(display()?.pixels.slice(0, 2)).toEqual([10, 11]);
});
