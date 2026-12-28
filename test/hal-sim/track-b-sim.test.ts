import { expect, test } from "bun:test";

import { type BleAddress, err, ok } from "@0xp/panio/hal";
import {
  AutoDevices,
  type PulseTransmission,
  type SimController,
  SimDeepSleepError,
  VirtualAudio,
  VirtualBleCentral,
  VirtualCamera,
  type VirtualGattPeripheral,
  VirtualPulse,
  VirtualSdCard,
  VirtualStepper,
  createSimBoard,
} from "@0xp/panio/hal-sim";
import {
  AP33772S,
  AT24C32,
  Canvas,
  FUSB302,
  ITG3205,
  Program,
  decodeJpegToCanvas,
  deepSleep,
  ms,
  sec,
} from "@0xp/panio/std";

import { AudioInput, AudioOutput } from "../../packages/std/src/audio.ts";
import { BleCentral } from "../../packages/std/src/ble-central.ts";
import { Camera } from "../../packages/std/src/camera.ts";
import { DHT11, DS18B20, DShot, IrNec, Ook433, PulsePin } from "../../packages/std/src/pulse.ts";
import { SdCard } from "../../packages/std/src/sd.ts";
import { Stepper } from "../../packages/std/src/stepper.ts";

const DONE = ok(undefined);
const HIGH = 0x80_00;
const PICTURE = { width: 160, height: 120 };

async function settle<T>(sim: SimController, operation: Promise<T>): Promise<T> {
  await sim.advance(2000);
  return operation;
}

function createCamera(sim: SimController): Camera {
  const pin = (name: string) => sim.pin(`CAM_${name}`);
  return new Camera({
    ...PICTURE,
    usePsram: true,
    xclk: pin("XCLK"),
    siod: pin("SIOD"),
    sioc: pin("SIOC"),
    vsync: pin("VSYNC"),
    href: pin("HREF"),
    pclk: pin("PCLK"),
    data: [
      ...([pin("Y2"), pin("Y3"), pin("Y4"), pin("Y5")] as const),
      ...([pin("Y6"), pin("Y7"), pin("Y8"), pin("Y9")] as const),
    ],
  });
}

/** One program that owns every Track B device of the board at the same time. */
function setup() {
  const { board, sim } = createSimBoard("esp32-s3-n16r8");
  const pin = (id: number) => sim.pin(`GPIO${id}`);
  const pcm = { sampleRateHz: 16_000 };
  const devices = {
    camera: createCamera(sim),
    sd: new SdCard({ cmd: pin(38), clk: pin(39), d0: pin(40) }),
    stepper: new Stepper(pin(1), pin(2), { enable: pin(3), maxSpeed: 1000 }),
    line: new PulsePin(pin(45)),
    esc: new DShot(pin(14)),
    ir: new IrNec(pin(21)),
    dht: new DHT11(pin(41)),
    probe: new DS18B20(pin(42)),
    ook: new Ook433(pin(47)),
    mic: new AudioInput(0, {
      ...pcm,
      mode: "pdm_rx",
      channels: 1,
      clkPin: pin(43),
      dataPin: pin(44),
    }),
    speaker: new AudioOutput(1, {
      ...pcm,
      channels: 2,
      clkPin: pin(0),
      wsPin: pin(19),
      dataPin: pin(20),
    }),
  };
  return { board, sim, pin, ...devices, program: new Program(board, { devices }) };
}

test("a camera with PSRAM shoots a JPEG that decodes onto colour and mono canvases", async () => {
  const { sim, camera, program } = setup();
  expect(camera.init()).toEqual(DONE);
  const buffer = new Uint8Array(32_768);
  const frame = await camera.capture(buffer);
  if (!frame.ok) throw new Error(frame.error);
  const jpeg = buffer.subarray(0, frame.value.length);

  const color = new Canvas(160, 120, "rgb565");
  expect(decodeJpegToCanvas(jpeg, color)).toEqual(ok(PICTURE));
  const red = (x: number) => color.getPixel(x, 60) >> 11;
  expect(red(4)).toBeLessThan(red(80));
  expect(red(80)).toBeLessThan(red(155));

  const mono = new Canvas(160, 120, "mono1");
  expect(decodeJpegToCanvas(jpeg, mono)).toEqual(ok(PICTURE));
  expect([mono.getPixel(4, 4), mono.getPixel(155, 115)]).toEqual([0, 1]);

  sim.camera.setNextFrame(Uint8Array.of(7, 8, 9), 3, 1);
  expect(await camera.capture(buffer)).toEqual(ok({ length: 3, width: 3, height: 1 }));
  expect([...buffer.subarray(0, 3)]).toEqual([7, 8, 9]);
  program.stop();
  expect(sim.camera.isOpen).toBe(false);
});

test("an SD card keeps files that the test can inspect and pull out", async () => {
  const { sim, sd } = setup();
  expect(await sd.mount()).toEqual(DONE);
  expect(sim.sd.config).toMatchObject({ sdmmc: true, cmd: { id: 38 } });
  expect(await sd.mkdir("logs")).toEqual(DONE);
  expect(await sd.write("logs/a.txt", "hi ä")).toEqual(DONE);
  const bytes = new Uint8Array(8);
  expect(await sd.read("logs/a.txt", bytes)).toEqual(ok(5));
  expect([...bytes]).toEqual([0x68, 0x69, 0x20, 0xc3, 0xa4, 0, 0, 0]);
  expect(await sd.readText("logs/a.txt")).toEqual(ok("hi ä"));
  expect(await sd.stat("logs/a.txt")).toEqual(ok({ size: 5, isDir: false }));
  expect(await sd.stat("logs")).toEqual(ok({ size: 0, isDir: true }));

  const outside = new Uint8Array(2);
  expect(await sim.sd.read("logs/a.txt", 0, outside)).toEqual(ok(2));
  expect([...outside]).toEqual([0x68, 0x69]);
  expect(await sd.remove("logs/a.txt")).toEqual(DONE);
  expect(await sd.stat("logs/a.txt")).toEqual(err("not_found"));
  sim.sd.setCardPresent(false);
  expect(await sd.stat("logs")).toEqual(err("no_card"));
});

test("a stepper moves on virtual time, drives its pins and stops halfway", async () => {
  const { board, sim, stepper, pin } = setup();
  const move = stepper.move(10);
  await sim.advanceUs(5002);
  expect(sim.stepper.position(0)).toBe(5);
  expect(board.hal.gpio.read(pin(2))).toBe(true);
  await sim.advanceUs(5000);
  expect(await move).toEqual(DONE);

  const back = stepper.moveTo(-5);
  expect(board.hal.gpio.read(pin(2))).toBe(false);
  await sim.advanceUs(15_002);
  expect(await back).toEqual(DONE);
  expect(stepper.position()).toBe(-5);

  const stopped = stepper.move(1000);
  await sim.advanceUs(3002);
  stepper.stop();
  expect(await stopped).toEqual(DONE);
  await sim.advance(100);
  expect(stepper.position()).toBe(-2);
});

/** Signal lengths of an eRPM reply in GCR bits, for a period of 32896 µs. */
const GCR_RUNS = [2, 1, 1, 1, 1, 1, 3, 1, 1, 2, 1, 1, 1, 2, 1, 100];
const DHT_BYTES = [61, 2, 4, 0x85, 200];
const SCRATCHPAD = [0x5e, 0xff, 0x4b, 0x46, 0x7f, 0xff, 0x0c, 0x10, 0x6a];

function dhtReply(): Uint16Array {
  const bits = DHT_BYTES.flatMap((byte) => [...byte.toString(2).padStart(8, "0")]);
  const data = bits.flatMap((bit) => [54, HIGH | (bit === "1" ? 71 : 24)]);
  return Uint16Array.of(HIGH | 25, 83, HIGH | 87, ...data, 50, 0);
}

/** Answers a reset with a presence pulse and every read slot with the next bit. */
function createProbe(): (frame: PulseTransmission) => Uint16Array {
  let bit = 0;
  return ({ pulses }) => {
    if (pulses[0] === 480) {
      return Uint16Array.of(HIGH | 30, 120, 0);
    }
    const isOne = (((SCRATCHPAD[bit >> 3] ?? 0) >> (bit % 8)) & 1) === 1;
    bit += 1;
    return isOne ? Uint16Array.of(HIGH | 70) : Uint16Array.of(45, HIGH | 25);
  };
}

test("pulse protocols talk to an ESC, a remote, sensors and a radio", async () => {
  const { sim, pin, line, esc, ir, dht, probe, ook } = setup();
  sim.pulse.inject(pin(45), Uint16Array.of(HIGH | 40, 60));
  const words = new Uint16Array(2);
  expect(await line.rx({ idleTicks: 200, timeoutMs: 5 }, words)).toEqual(ok(2));
  expect([...words]).toEqual([HIGH | 40, 60]);
  const silent = line.rx({ idleTicks: 200, timeoutMs: 5 }, words);
  await sim.advance(5);
  expect(await silent).toEqual(err("timeout"));

  const telemetry = GCR_RUNS.map((n, i) => ((i % 2) * HIGH) | Math.round((n * 40) / 3));
  sim.pulse.respond(pin(14), () => Uint16Array.of(HIGH | 280, ...telemetry));
  expect(await esc.sendBidirectional(1046)).toEqual(ok(32_896));
  expect(sim.pulse.sent.at(-1)).toMatchObject({ pin: { id: 14 }, idleLevel: true });

  sim.pulse.loopback(pin(21));
  expect(await ir.send(0x41, 0x42)).toEqual(DONE);
  const nec = { address: 0x41, command: 0x42, extended: false, repeat: false };
  expect(await ir.receive()).toEqual(ok(nec));

  sim.pulse.respond(pin(41), dhtReply);
  expect(await dht.read()).toEqual(ok({ humidity: 61.2, tempC: -4.5 }));
  sim.pulse.respond(pin(42), createProbe());
  expect(await settle(sim, probe.readTempC())).toEqual(ok(-10.125));

  sim.pulse.loopback(pin(47));
  expect(await ook.send(0xa5_5a_01)).toEqual(DONE);
  expect(await ook.receive(24)).toEqual(ok(0xa5_5a_01));
});

test("a microphone and a speaker run at their sample rate on virtual time", async () => {
  const { sim, mic, speaker } = setup();
  sim.audio.setInput(0, (frame) => frame - 80);
  expect([mic.open(), speaker.open()]).toEqual([DONE, DONE]);
  const heard = new Int16Array(160);
  for (const first of [-80, 80]) {
    const reading = mic.read(heard);
    await sim.advance(9);
    expect(Bun.peek.status(reading)).toBe("pending");
    await sim.advance(1);
    expect(await reading).toEqual(DONE);
    expect([heard[0], heard.at(-1)]).toEqual([first, first + 159]);
  }

  const stereo = Int16Array.from({ length: 320 }, (_, index) => (index % 2 === 0 ? index : -index));
  const writing = speaker.write(stereo);
  await sim.advance(9);
  expect(Bun.peek.status(writing)).toBe("pending");
  await sim.advance(1);
  expect(await writing).toEqual(DONE);
  expect(sim.audio.output(1)).toEqual(stereo);
});

const SENSOR: BleAddress = [0xc0, 1, 2, 3, 4, 5];

function heartRateSensor(written: number[][]): VirtualGattPeripheral {
  return {
    addr: SENSOR,
    addrType: 1,
    name: "HR",
    services: [
      {
        uuid: "180d",
        characteristics: [
          { uuid: "2a38", value: [2] },
          { uuid: "2a39", write: true, onWrite: (data) => written.push([...data]) },
          { uuid: "2a37", notify: true },
        ],
      },
    ],
  };
}

test("a Pico W finds a peripheral, reads, writes and gets its notifications", async () => {
  const { board, sim } = createSimBoard("picow");
  const central = new BleCentral(board.ble);
  const program = new Program(board, { devices: { central } });
  const written: number[][] = [];
  sim.bleCentral.addPeripheral(heartRateSensor(written));

  const scan = await settle(sim, central.scan(sec(2)));
  expect(scan).toEqual(ok([{ addr: SENSOR, addrType: 1, rssi: -60, name: "HR" }]));
  expect(await central.connect(SENSOR, 1)).toEqual(DONE);
  const value = new Uint8Array(4);
  expect(await central.read("180d", "2a38", value)).toEqual(ok(1));
  expect(value[0]).toBe(2);
  expect(await central.write("180d", "2a39", Uint8Array.of(1))).toEqual(DONE);
  expect(written).toEqual([[1]]);

  const notified = central.subscribe("180d", "2a37", value, sec(1));
  await sim.advance(500);
  expect(sim.bleCentral.pushNotification("180d", "2a37", [0, 72])).toBe(true);
  expect(await notified).toEqual(ok(2));
  expect(value[1]).toBe(72);
  const missed = central.subscribe("180d", "2a37", value, sec(1));
  expect(await settle(sim, missed)).toEqual(err("io_error"));
  program.stop();
  expect(sim.bleCentral.isConnected()).toBe(false);
});

const SUBSYSTEMS = {
  stepper: VirtualStepper,
  camera: VirtualCamera,
  sd: VirtualSdCard,
  pulse: VirtualPulse,
  audio: VirtualAudio,
  bleCentral: VirtualBleCentral,
} as const;

test.each([
  ["esp32-s3", ["stepper", "camera", "sd", "pulse", "audio", "bleCentral"]],
  ["esp32", ["stepper", "camera", "sd", "pulse", "audio"]],
  ["esp32-c3", ["stepper", "sd", "pulse", "audio", "bleCentral"]],
  ["picow", ["stepper", "sd", "pulse", "audio", "bleCentral"]],
  ["pico", ["stepper", "sd", "pulse", "audio"]],
  ["arduino-nano", ["stepper"]],
] as const)("%s has %p", (boardId, present: readonly string[]) => {
  const { board, sim } = createSimBoard(boardId);
  for (const name of ["stepper", "camera", "sd", "pulse", "audio", "bleCentral"] as const) {
    if (present.includes(name)) {
      expect(sim[name]).toBeInstanceOf(SUBSYSTEMS[name]);
      expect(board.hal[name]).toBeDefined();
    } else {
      expect(() => sim[name]).toThrow(`${boardId} has no ${name}`);
      expect(board.hal).not.toContainKey(name);
    }
  }
});

test("a camera only opens with PSRAM on a board that has it", () => {
  const { hal } = createSimBoard("esp32-s3").board;
  const camera = createCamera(createSimBoard("esp32-s3-n16r8").sim);
  camera.attachHal(hal);
  expect(camera.init()).toEqual(err("invalid"));
});

test("every boot after a deep sleep finds its devices closed and the outside unchanged", async () => {
  const { board, sim, pin, camera, sd, mic } = setup();
  sim.audio.setInput(0, () => 7);
  expect([camera.init(), mic.open(), await sd.mount()]).toEqual([DONE, DONE, DONE]);
  expect(await sd.write("boots", "1")).toEqual(DONE);
  const pcm = { mode: "pdm_rx", sampleRateHz: 16_000, channels: 1 } as const;
  const capture = { idleTicks: 200, timeoutMs: 5 };
  for (let boot = 2; boot <= 6; boot += 1) {
    expect(() => deepSleep({ after: ms(50) })).toThrow(SimDeepSleepError);
    expect([sim.camera.isOpen, sim.sd.isMounted()]).toEqual([false, false]);
    await sim.advance(60);

    const devices = {
      camera: createCamera(sim),
      sd: new SdCard({ cmd: pin(38), clk: pin(39), d0: pin(40) }),
      stepper: new Stepper(pin(1), pin(2)),
      line: new PulsePin(pin(45)),
      mic: new AudioInput(0, { ...pcm, clkPin: pin(43), dataPin: pin(44) }),
    };
    new Program(board, { devices });
    expect([devices.camera.init(), devices.mic.open()]).toEqual([DONE, DONE]);
    expect(await devices.sd.mount()).toEqual(DONE);
    expect(await devices.sd.readText("boots")).toEqual(ok("1"));
    const heard = new Int16Array(16);
    expect(await settle(sim, devices.mic.read(heard))).toEqual(DONE);
    expect(heard[0]).toBe(7);
    sim.pulse.inject(pin(45), Uint16Array.of(HIGH | 40));
    expect(await devices.line.rx(capture, new Uint16Array(1))).toEqual(ok(1));

    expect(devices.stepper.position()).toBe(0);
    void devices.stepper.move(100);
    void devices.line.rx(capture, new Uint16Array(1));
    await sim.advance(3);
    expect(sim.stepper.position(0)).toBe(3);
  }
});

test("a deep sleep ends a scan, so that the next boot can start one", async () => {
  const { board, sim } = createSimBoard("picow");
  new Program(board, { devices: { central: new BleCentral(board.ble) } });
  sim.bleCentral.addPeripheral(heartRateSensor([]));
  const cut = sim.bleCentral.scan(5000, 4);
  await sim.advance(1);
  expect(() => deepSleep({ after: ms(50) })).toThrow(SimDeepSleepError);
  expect(await cut).toMatchObject({ ok: true });
  const next = sim.bleCentral.scan(10, 4);
  await sim.advance(10);
  expect(await next).toMatchObject(ok([{ addr: SENSOR }]));
});

test("a deep sleep stops the motor and drops the link of a BLE central", async () => {
  const { board, sim } = createSimBoard("picow");
  const central = new BleCentral(board.ble);
  const stepper = new Stepper(sim.pin("GP2"), sim.pin("GP3"));
  const program = new Program(board, { devices: { central, stepper } });
  sim.bleCentral.addPeripheral(heartRateSensor([]));
  expect(await central.connect(SENSOR, 1)).toEqual(DONE);
  void stepper.move(100);
  await sim.advance(3);
  expect(() => deepSleep({ after: ms(50) })).toThrow(SimDeepSleepError);
  expect(sim.bleCentral.isConnected()).toBe(false);
  const edges: string[] = [];
  sim.subscribe((event) => {
    if (event.type === "pin_change") edges.push(event.pinName);
  });
  await sim.advance(60);
  expect(edges).toEqual([]);
  program.stop();
  const next = new BleCentral(board.ble);
  next.attachHal(board.hal);
  expect(await next.connect(SENSOR, 1)).toEqual(DONE);
});

test("deep sleep and reset prevent conditions of the previous boot from settling", async () => {
  const { board, sim } = createSimBoard("esp32-s3");
  const seen: string[] = [];
  const first = new Program(board, { state: { go: false } });
  first.when(
    () => first.state.go,
    () => {
      seen.push("boot1");
    },
  );
  first.state.go = true;
  expect(() => deepSleep({ after: ms(50) })).toThrow(SimDeepSleepError);
  await sim.advance(60);
  expect(seen).toEqual([]);

  const second = new Program(board, { state: { go: false } });
  second.when(
    () => second.state.go,
    () => {
      seen.push("boot2");
    },
  );
  second.state.go = true;
  await sim.advance(0);
  expect(seen).toEqual(["boot2"]);

  const third = new Program(board, { state: { go: false } });
  third.when(
    () => third.state.go,
    () => {
      seen.push("boot3");
    },
  );
  third.state.go = true;
  expect(() => deepSleep()).toThrow(SimDeepSleepError);
  sim.wake("reset");
  await sim.advance(10);
  expect(seen).toEqual(["boot2"]);
  second.stop();
  await sim.dispose();
});

test.each([
  ["esp32", true],
  ["esp32-s3", true],
  ["esp32-c3", false],
  ["esp32-c6", false],
  ["picow", false],
] as const)("%s mounts a card over SDMMC: %p", async (boardId, isSupported) => {
  const { board, sim } = createSimBoard(boardId);
  const [cmd, clk, d0] = Object.values(board.pins);
  const sd = new SdCard({ cmd: cmd!, clk: clk!, d0: d0! });
  sd.attachHal(board.hal);
  expect(await sd.mount()).toEqual(isSupported ? DONE : err("invalid"));
  expect(sim.sd.isMounted()).toBe(isSupported);
});

test("auto-detected power chips and a gyroscope share a bus with an EEPROM", async () => {
  const { board, sim } = createSimBoard("picow", new AutoDevices());
  const attached: string[] = [];
  sim.subscribe((event) => {
    if (event.type === "device_attached") attached.push(`${event.deviceId} ${event.kind}`);
  });
  const wiring = { sda: sim.pin("GP4"), scl: sim.pin("GP5") };
  const eeprom = new AT24C32(board.i2c0, wiring);
  const port = new FUSB302(board.i2c0, { ...wiring, address: 0x25 });
  const sink = new AP33772S(board.i2c0, { ...wiring, address: 0x53 });
  const gyro = new ITG3205(board.i2c0, { ...wiring, address: 0x69 });
  const program = new Program(board, { devices: { eeprom, port, sink, gyro } });

  expect(await settle(sim, eeprom.readByte(0x30))).toEqual(err("nack"));
  expect(await settle(sim, port.detectCc())).toEqual(ok(1));
  expect(await settle(sim, sink.readStatus())).toMatchObject({ value: { voltageMv: 5040 } });
  expect(await settle(sim, gyro.init())).toEqual(DONE);
  expect(attached).toEqual(["i2c0:0x25 fusb302", "i2c0:0x53 ap33772s", "i2c0:0x69 itg3205"]);
  program.stop();
});
