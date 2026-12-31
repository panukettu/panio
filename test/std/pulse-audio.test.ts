import { afterEach, beforeEach, expect, test } from "bun:test";

import { HIGH, createPin, err, ok, type Hal } from "@0xp/panio/hal";
import { createSimBoard, type SimController } from "@0xp/panio/hal-sim";

import { VirtualAudio } from "../../packages/hal-sim/src/audio.ts";
import { VirtualPulse } from "../../packages/hal-sim/src/pulse.ts";
import { AudioInput, AudioOutput } from "../../packages/std/src/audio.ts";
import { DHT11, DS18B20, DShot, IrNec, Ook433, Pulse } from "../../packages/std/src/pulse.ts";

const pin = createPin(4, "GP4", ["gpio"]);
const wsPin = createPin(5, "GP5", ["gpio"]);
const dataPin = createPin(6, "GP6", ["gpio"]);
const pcm = { sampleRateHz: 16_000, channels: 2, clkPin: pin, wsPin, dataPin };
const high = 0x8000;
const config = { idleTicks: 200, timeoutMs: 5 };
let sim: SimController;
let hal: Hal;
let pulse: VirtualPulse;
let audio: VirtualAudio;

beforeEach(() => {
  const { board, sim: controller } = createSimBoard("pico");
  sim = controller;
  pulse = new VirtualPulse(board.hal.clock);
  audio = new VirtualAudio();
  hal = { ...board.hal, pulse: pulse.hal, audio: audio.hal };
});

afterEach(async () => {
  await sim.dispose();
});

test("Pulse preserves odd halves, queued frames and the caller's receive capacity", async () => {
  const line = new Pulse(pin, { tickHz: 2_000_000, idleLevel: HIGH });
  const into = new Uint16Array(3);
  const words = Uint16Array.of(50, high | 100, 0x7fff);
  line.attachHal(hal);
  pulse.loopback(pin);
  pulse.inject(pin, Uint16Array.of(50));
  expect(await line.txRx(new Uint16Array(0), config, into)).toEqual(err("invalid"));
  expect(await line.tx(words)).toEqual(ok(undefined));
  words.fill(0);
  expect(await line.rx(config, into)).toEqual(ok(1));
  expect(into[0]).toBe(50);
  expect(await line.rx(config, into)).toEqual(ok(3));
  expect([...into]).toEqual([50, high | 100, 0x7fff]);
  expect(await line.txRx(into, config, new Uint16Array(2))).toEqual(err("overrun"));
  line.detachHal();
  expect(await line.tx(into)).toEqual(err("invalid"));
  const carrier = new Pulse(pin, { tickHz: 20, carrierHz: 25, idleLevel: HIGH });
  carrier.attachHal(hal);
  expect(await carrier.tx(Uint16Array.of(high | 5, 5))).toEqual(ok(undefined));
  expect(pulse.sent.at(-1)).toMatchObject({ tickHz: 20, carrierHz: 25, idleLevel: true });
});

test("pending capture handles busy, late arrival, and timeout without consuming the next frame", async () => {
  const line = new Pulse(pin);
  line.attachHal(hal);
  const into = new Uint16Array(3);
  const first = line.rx(config, into);
  expect(await line.rx(config, into)).toEqual(err("busy"));
  await sim.advance(3);
  pulse.inject(pin, Uint16Array.of(high | 40, 60));
  expect(await first).toEqual(ok(2));
  expect([...into]).toEqual([high | 40, 60, 0]);
  const second = line.rx(config, into);
  await sim.advance(5);
  expect(await second).toEqual(err("timeout"));
  pulse.inject(pin, Uint16Array.of(high | 35));
  expect(await line.rx(config, into)).toEqual(ok(1));
});

const rates = [
  ["DShot150", 67, 50, 25],
  ["DShot300", 33, 25, 13],
  ["DShot600", 17, 13, 6],
] as const;
for (const [speed, period, one, zero] of rates) {
  test(`${speed} packs the throttle and telemetry checksums MSB first`, async () => {
    const esc = new DShot(pin, speed);
    esc.attachHal(hal);
    expect(await esc.sendThrottle(1046)).toEqual(ok(undefined));
    const bits = "1000001011000110";
    const active = [...bits].map((b) => (b === "1" ? one : zero));
    expect(pulse.sent[0]).toMatchObject({ tickHz: 10_000_000, idleLevel: false, carrierHz: 0 });
    expect(pulse.sent[0]?.pulses).toEqual(
      Uint16Array.from(active.flatMap((t) => [high | t, period - t])),
    );
    await esc.sendThrottle(2047, true);
    expect(pulse.sent[1]?.pulses).toEqual(
      Uint16Array.from(active.flatMap(() => [high | one, period - one])),
    );
  });
}

test("bidirectional DShot inverts polarity and CRC, then reads GCR eRPM with merged idle", async () => {
  const esc = new DShot(pin, "DShot600");
  esc.attachHal(hal);
  const runs = [2, 1, 1, 1, 1, 1, 3, 1, 1, 2, 1, 1, 1, 2, 1, 100];
  const reply = Uint16Array.from(runs, (n, i) => ((i % 2) * high) | Math.round((n * 40) / 3));
  pulse.respond(pin, () => Uint16Array.of(high | 280, ...reply));
  expect(await esc.sendBidirectional(1046)).toEqual(ok(32896));
  const active = [..."1000001011001001"].map((b) => (b === "1" ? 13 : 6));
  expect(pulse.sent[0]?.idleLevel).toBe(true);
  expect(pulse.sent[0]?.pulses).toEqual(
    Uint16Array.from(active.flatMap((t) => [t, high | (17 - t)])),
  );
  reply[0] = 1;
  expect(await esc.sendBidirectional(1046)).toEqual(err("framing"));
});

test("stopped motors and extended telemetry report no period, a bad GCR checksum fails", async () => {
  const esc = new DShot(pin, "DShot300");
  esc.attachHal(hal);
  const stopped = [2, 1, 1, 1, 2, 1, 1, 1, 2, 1, 1, 1, 1, 1, 3];
  const temperature = [1, 3, 2, 1, 2, 1, 2, 3, 1, 2, 2, 1];
  const badCrc = [2, 1, 1, 1, 1, 1, 3, 1, 1, 2, 1, 1, 1, 3, 1];
  for (const runs of [stopped, temperature, badCrc]) {
    pulse.inject(
      pin,
      Uint16Array.from(runs, (n, i) => ((i % 2) * high) | Math.round((n * 80) / 3)),
    );
  }
  expect(await esc.sendBidirectional(0)).toEqual(ok(0));
  expect(await esc.sendBidirectional(120)).toEqual(ok(0));
  expect(await esc.sendBidirectional(120)).toEqual(err("framing"));
});

test("NEC sends 38 kHz marks LSB first and reads standard, extended and inverted repeat frames", async () => {
  const ir = new IrNec(pin);
  ir.attachHal(hal);
  pulse.loopback(pin);
  for (const [address, extended] of [
    [0x41, false],
    [0xbeef, true],
  ] as const) {
    await ir.send(address, 0x42, extended);
    expect(await ir.receive()).toEqual(ok({ address, command: 0x42, extended, repeat: false }));
  }
  expect(pulse.sent[0]?.carrierHz).toBe(38000);
  const frame = pulse.sent[0]!.pulses.slice();
  expect(frame.length).toBe(67);
  expect([...frame.slice(0, 6)]).toEqual([high | 9000, 4500, high | 562, 1687, high | 562, 562]);
  pulse.inject(pin, Uint16Array.of(9000, high | 2250, 562, 0));
  expect(await ir.receive()).toEqual(ok({ address: 0, command: 0, extended: false, repeat: true }));
  frame[65] = 562;
  pulse.inject(pin, frame);
  expect(await ir.receive()).toEqual(err("framing"));
});

function dht(bytes: number[]) {
  const words = [high | 25, 83, high | 87];
  for (const byte of bytes) {
    for (let i = 7; i >= 0; i--) words.push(54, high | ((byte >> i) & 1 ? 71 : 24));
  }
  return Uint16Array.of(...words, 50, 0);
}

test("DHT11 reads signed tenths and rejects a bad checksum or truncated response", async () => {
  const sensor = new DHT11(pin);
  sensor.attachHal(hal);
  pulse.respond(pin, () => dht([61, 2, 4, 0x85, 200]));
  expect(await sensor.read()).toEqual(ok({ humidity: 61.2, tempC: -4.5 }));
  expect(pulse.sent[0]?.pulses).toEqual(Uint16Array.of(18000));
  pulse.respond(pin, () => dht([61, 2, 4, 0x85, 201]));
  expect(await sensor.read()).toEqual(err("framing"));
  pulse.respond(pin, () => Uint16Array.of(83, high | 87));
  expect(await sensor.read()).toEqual(err("framing"));
});

test("DHT11 ignores a slow release before the response or the first data bit", async () => {
  const sensor = new DHT11(pin);
  sensor.attachHal(hal);
  const frame = dht([61, 2, 4, 0x85, 200]);
  for (const start of [0, 1, 3]) {
    pulse.inject(pin, Uint16Array.of(14, high | 25, ...frame.subarray(start)));
    expect(await sensor.read()).toEqual(ok({ humidity: 61.2, tempC: -4.5 }));
  }
  pulse.inject(pin, Uint16Array.of(15, ...frame));
  expect(await sensor.read()).toEqual(err("framing"));
});

function oneWire(crc: number, slow = false) {
  const scratch = [0x5e, 0xff, 0x4b, 0x46, 0x7f, 0xff, 0x0c, 0x10, crc];
  let bit = 0;
  pulse.respond(pin, ({ pulses }) => {
    if (pulses[0] === 480) return Uint16Array.of(...(slow ? [12] : []), high | 30, 120, 0);
    expect(pulses).toEqual(Uint16Array.of(5));
    const one = (scratch[bit >> 3]! >> (bit % 8)) & 1;
    bit++;
    if (slow)
      return one ? Uint16Array.of(12, high | 58) : Uint16Array.of(4, high | 3, 45, high | 18);
    return one ? Uint16Array.of(high | 70) : Uint16Array.of(45, high | 25);
  });
}

test("DS18B20 resets, skips ROM, waits for conversion, reads LSB first and checks Dallas CRC", async () => {
  const sensor = new DS18B20(pin);
  sensor.attachHal(hal);
  oneWire(0x6a);
  const read = sensor.readTempC();
  await sim.advance(749);
  expect(pulse.sent).toHaveLength(2);
  await sim.advance(10);
  expect(await read).toEqual(ok(-10.125));
  const commands = pulse.sent.filter((t) => t.pulses.length === 32);
  expect(
    commands.map(({ pulses }) =>
      Array.from(pulses.filter((_, i) => !(i % 2)))
        .map((t) => Number(t === 6))
        .join(""),
    ),
  ).toEqual(["0011001100100010", "0011001101111101"]);
  oneWire(0x6b);
  const corrupt = sensor.readTempC();
  await sim.advance(760);
  expect(await corrupt).toEqual(err("framing"));
  pulse.respond(pin, () => Uint16Array.of(12, high | 480));
  expect(await sensor.readTempC()).toEqual(err("nack"));
});

test("DS18B20 skips a slow release on reset and on both kinds of read slot", async () => {
  const sensor = new DS18B20(pin);
  sensor.attachHal(hal);
  oneWire(0x6a, true);
  const read = sensor.readTempC();
  await sim.advance(760);
  expect(await read).toEqual(ok(-10.125));
});

test("OOK433 sends MSB first with trailing sync, accepts leading sync and unsigned 32-bit codes", async () => {
  const radio = new Ook433(pin);
  radio.attachHal(hal);
  pulse.loopback(pin);
  await radio.send(0x80000001, 32);
  expect(await radio.receive(32)).toEqual(ok(0x80000001));
  const words = pulse.sent[0]!.pulses;
  expect([...words.slice(0, 4)]).toEqual([high | 1050, 350, high | 350, 1050]);
  expect([...words.slice(-2)]).toEqual([high | 350, 10850]);
  pulse.inject(pin, Uint16Array.of(high | 350, 10850, high | 1050, 350, high | 350, 1050));
  expect(await radio.receive(2)).toEqual(ok(2));
  pulse.inject(pin, Uint16Array.of(high | 350, 350));
  expect(await radio.receive(1)).toEqual(err("framing"));
  expect(await radio.send(42, 33)).toEqual(err("invalid"));
});

for (const mode of ["i2s_rx", "pdm_rx"] as const) {
  test(`${mode} reads a continuous injected PCM waveform across buffers`, async () => {
    const input = new AudioInput(0, { ...pcm, mode, channels: 1 });
    input.attachHal(hal);
    audio.setInput(
      0,
      (frame, channel, cfg) =>
        Math.round(12000 * Math.sin((2 * Math.PI * 4000 * frame) / cfg.sampleRateHz)) + channel,
    );
    const buf = new Int16Array(3);
    expect(await input.read(buf)).toEqual(err("invalid"));
    expect(input.open()).toEqual(ok(undefined));
    expect(await input.read(buf)).toEqual(ok(undefined));
    expect([...buf]).toEqual([0, 12000, 0]);
    expect(await input.read(buf)).toEqual(ok(undefined));
    expect([...buf]).toEqual([-12000, 0, 12000]);
    input.close();
    expect(await input.read(buf)).toEqual(err("invalid"));
  });
}

async function timeReads(timed: VirtualAudio, times: number[]) {
  for (const size of [1, 32, 32]) {
    expect(await timed.hal.read(0, new Int16Array(size))).toEqual(ok(undefined));
    times.push(hal.clock.nowMs());
  }
}

async function timeWrite(timed: VirtualAudio) {
  expect(await timed.hal.write(1, new Int16Array(128))).toEqual(ok(undefined));
  return hal.clock.nowMs();
}

test("clocked audio yields between buffers and times stereo frames and short reads", async () => {
  const timed = new VirtualAudio(hal.clock);
  expect(timed.hal.open(0, { ...pcm, mode: "pdm_rx", channels: 1 }).ok).toBe(true);
  expect(timed.hal.open(1, { ...pcm, mode: "i2s_tx" }).ok).toBe(true);
  const times: number[] = [];
  const loop = timeReads(timed, times);
  const write = timeWrite(timed);
  await sim.advance(3);
  expect(times).toEqual([1, 3]);
  await sim.advance(1);
  expect(await write).toBe(4);
  await sim.advance(1);
  await loop;
  expect(times).toEqual([1, 3, 5]);
});

test("clocked audio rejects overlapping transfers and aborts in-flight ones on close", async () => {
  const timed = new VirtualAudio(hal.clock);
  timed.setInput(0, (frame) => 100 + frame);
  expect(timed.hal.open(0, { ...pcm, mode: "i2s_rx", channels: 1 }).ok).toBe(true);
  expect(timed.hal.open(1, { ...pcm, mode: "i2s_tx", channels: 1 }).ok).toBe(true);
  const rx = new Int16Array(64).fill(7);
  const read = timed.hal.read(0, rx);
  expect(await timed.hal.read(0, new Int16Array(64))).toEqual(err("busy"));
  timed.hal.close(0);
  await sim.advance(0);
  expect(await Promise.race([read, Promise.resolve(undefined)])).toEqual(err("bus"));
  expect(rx.every((sample) => sample === 7)).toBe(true);

  const tx = new Int16Array(64).fill(42);
  const write = timed.hal.write(1, tx);
  expect(await timed.hal.write(1, new Int16Array(64))).toEqual(err("busy"));
  timed.hal.close(1);
  await sim.advance(0);
  expect(await Promise.race([write, Promise.resolve(undefined)])).toEqual(err("bus"));
  expect(timed.output(1)).toEqual(Int16Array.of());

  expect(timed.hal.open(1, { ...pcm, mode: "i2s_tx", channels: 1 }).ok).toBe(true);
  const live = Int16Array.of(1, 2, 3, 4);
  const completed = timed.hal.write(1, live);
  live.fill(99);
  await sim.advance(2);
  expect(await completed).toEqual(ok(undefined));
  expect(timed.output(1)).toEqual(Int16Array.of(1, 2, 3, 4));
});

test("only I2S needs word select, and invalid formats leave the slot free", () => {
  const config = { clkPin: pin, dataPin, sampleRateHz: 16_000, channels: 1 };
  const noWs = new AudioInput(0, { ...config, mode: "i2s_rx" });
  const badChannels = new AudioInput(0, { ...config, mode: "pdm_rx", channels: 2 });
  const mic = new AudioInput(0, { ...config, mode: "pdm_rx" });
  for (const device of [noWs, badChannels, mic]) device.attachHal(hal);
  expect(noWs.open()).toEqual(err("invalid"));
  expect(badChannels.open()).toEqual(err("invalid"));
  expect(mic.open()).toEqual(ok(undefined));
  mic.close();
});

test("independent audio slots preserve stereo ordering and capture output before buffer reuse", async () => {
  const output = new AudioOutput(1, pcm);
  const input = new AudioInput(0, { ...pcm, mode: "i2s_rx" });
  const other = new AudioOutput(1, pcm);
  for (const device of [output, input, other]) device.attachHal(hal);
  expect(output.open().ok).toBe(true);
  expect(input.open().ok).toBe(true);
  expect(other.open()).toEqual(err("busy"));
  other.close();
  audio.setInput(0, (frame, ch) => (ch === 0 ? -32768 + frame : 32767 - frame));
  const buf = new Int16Array(4);
  await input.read(buf);
  expect(await output.write(buf)).toEqual(ok(undefined));
  buf.fill(0);
  expect(audio.output(1)).toEqual(Int16Array.of(-32768, 32767, -32767, 32766));
  expect(await output.write(new Int16Array(3))).toEqual(err("invalid"));
  output.detachHal();
  expect(other.open().ok).toBe(true);
  other.close();
  input.close();
});
