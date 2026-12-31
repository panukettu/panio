import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import { doctor } from "#builder";
import { type CompileResult, compileProject } from "#compiler";

import { execute as executeC11, spy } from "./c11.ts";

const ROOT = join(import.meta.dir, "../..");
const WARNINGS = ["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror"];
const INCLUDES = ["runtime/include", "runtime/rt", "test/runtime"].map((path) => `-I${path}`);
const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import { AS5600, Analog, Button, GC9A01, HIGH, HX711, I2cDevice, INA226, INA3221, In, LD2410C, LOW, Led, MT6701, Motor, NONE, Out, Program, Pulse, SSD1306, ST7789, Servo, SpiDevice, Uart, hz, log, ms, rgb565, sleep } from "@0xp/panio/std";
import type { u8 } from "@0xp/panio/hal";
`;

interface App {
  readonly board: BoardId;
  readonly source: string;
  readonly heapBytes?: number;
}

function compile({ board, source, heapBytes }: App): Promise<CompileResult> {
  return compileProject({
    board: getBoard(board),
    entry: "main.ts",
    projectRoot: join(ROOT, "test/compiler/virtual"),
    virtualFiles: { "main.ts": PRELUDE + source },
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

/* ---- Programs ---- */

const I2C = "sda: board.pins.GP4, scl: board.pins.GP5";
const SPI = "sck: board.pins.GP18, mosi: board.pins.GP19";
const RAW_SPI = `new SpiDevice(board.spi0, { ${SPI}, miso: board.pins.GP16, cs: board.pins.GP20, mode: 3 })`;
const GC9A01_ON_SPI0 = `new GC9A01(board.spi0, { ${SPI}, cs: board.pins.GP17, dc: board.pins.GP21, rst: board.pins.GP22, width: 8, height: 4 })`;

const ST7789_ON_SPI0 = `new ST7789(board.spi0, { ${SPI}, cs: board.pins.GP17, dc: board.pins.GP21, rst: board.pins.GP22, width: 8, height: 4 })`;

const SENSORS = `
  const program = new Program(board, {
    devices: {
      relay: new Out(board.pins.GP12, HIGH),
      door: new In(board.pins.GP13, HIGH),
      fan: new Motor({ in1: board.pins.GP10, in2: board.pins.GP11 }),
      scale: new HX711(board.pins.GP14, board.pins.GP15, { scale: 2, offset: -100 }),
      battery: new INA226(board.i2c0, { ${I2C} }),
      rails: new INA3221(board.i2c0, { ${I2C}, address: 0x41, shunt2Ohms: 0.05 }),
      knob: new MT6701(board.i2c0, { ${I2C} }),
      wheel: new AS5600(board.i2c0, { ${I2C} }),
      radar: new LD2410C(board.uart1, { tx: board.pins.GP8, rx: board.pins.GP9 }),
      oled: new SSD1306(board.i2c1, { sda: board.pins.GP2, scl: board.pins.GP3, width: 72, height: 40 }),
    },
  });
  const { relay, door, fan, scale, battery, rails, knob, wheel, radar, oled } = program.devices;
  program.on(door.change, async (isHigh) => { await sleep(ms(3)); log(\`late \${isHigh};\`); });
  program.on(door.change, (isHigh) => log(\`change \${isHigh};\`));
  program.on(door.rise, () => { relay.toggle(); log(\`rose \${door.read()} \${relay.value()};\`); });
  program.on(door.fall, async () => { await sleep(ms(3)); log(\`fell \${door.read()};\`); });
  program.spawn(async () => {
    log(\`relay \${relay.value()} \`);
    relay.low();
    log(\`\${relay.value()} \`);
    relay.write(true);
    log(\`\${relay.value()} \`);
    relay.high();
    log(\`\${relay.value()};\`);
    await sleep(ms(10));
    const power = await battery.read();
    if (power.ok) {
      const { busVolts, shuntVolts, currentAmps, powerWatts } = power.value;
      log(\`battery \${busVolts.toFixed(3)} \${shuntVolts.toFixed(4)} \${currentAmps.toFixed(3)} \${powerWatts.toFixed(3)};\`);
    }
  });
  program.spawn(async () => {
    await sleep(ms(30));
    const rail = await rails.read(2);
    if (rail.ok) {
      const { busVolts, shuntVolts, currentAmps, powerWatts } = rail.value;
      log(\`rail \${busVolts.toFixed(3)} \${shuntVolts.toFixed(4)} \${currentAmps.toFixed(3)} \${powerWatts.toFixed(3)};\`);
    }
    await sleep(ms(20));
    const angle = await knob.read();
    if (angle.ok) log(\`knob \${angle.value.raw} \${angle.value.degrees.toFixed(1)};\`);
  });
  program.spawn(async () => {
    await sleep(ms(80));
    const turn = await wheel.read();
    if (turn.ok) {
      const { raw, degrees, magnetDetected, magnetTooWeak, magnetTooStrong } = turn.value;
      log(\`wheel \${raw} \${degrees.toFixed(1)} \${magnetDetected} \${magnetTooWeak} \${magnetTooStrong};\`);
    }
    await sleep(ms(15));
    const seen = await radar.read();
    if (seen.ok) {
      const { targetState, movingDistanceCm, movingEnergy, stationaryDistanceCm, stationaryEnergy, detectionDistanceCm } = seen.value;
      log(\`radar \${targetState} \${movingDistanceCm} \${movingEnergy} \${stationaryDistanceCm} \${stationaryEnergy} \${detectionDistanceCm};\`);
    }
  });
  program.spawn(async () => {
    await sleep(ms(120));
    fan.drive(0.5);
    await sleep(ms(10));
    fan.drive(-1);
    await sleep(ms(10));
    fan.brake();
    await sleep(ms(10));
    fan.coast();
    await sleep(ms(10));
    const started = await oled.init();
    oled.canvas.fillRect(0, 0, 72, 40);
    const shown = await oled.flush();
    log(\`oled \${started.ok} \${shown.ok};\`);
  });
  program.spawn(async () => {
    await sleep(ms(200));
    const raw = await scale.readRaw();
    if (raw.ok) log(\`scale \${raw.value}\`);
    const loaded = await scale.read();
    if (loaded.ok) log(\` \${loaded.value.toFixed(1)}\`);
    await scale.tare(3);
    const empty = await scale.read();
    if (empty.ok) log(\` \${empty.value.toFixed(1)}\`);
    scale.setScale(4);
    scale.setOffset(-8);
    const tuned = await scale.read();
    if (tuned.ok) log(\` \${tuned.value.toFixed(1)};\`);
    await sleep(ms(100));
    const missing = await scale.read();
    if (!missing.ok) log(\`scale \${missing.error};\`);
  });`;

/** The display and the raw device use the bus at the same time. */
function panels(lcd: string): string {
  return `
  const program = new Program(board, { devices: { lcd: ${lcd}, radio: ${RAW_SPI} } });
  const { lcd, radio } = program.devices;
  const ASK: readonly u8[] = [0xA5, 7];
  program.every(ms(20), async () => { await radio.write(ASK); });
  program.spawn(async () => {
    const started = await lcd.init();
    log(\`init \${started.ok};\`);
    await sleep(ms(1000));
  });
  program.spawn(async () => {
    await sleep(ms(1000));
    lcd.canvas.fillRect(0, 0, 8, 4, rgb565(255, 0, 0));
    const shown = await lcd.flush();
    log(\`flush \${shown.ok};\`);
  });
  program.spawn(async () => {
    await sleep(ms(1000));
    const reply: u8[] = [0, 0];
    const swapped = await radio.transfer(ASK, reply);
    if (swapped.ok) log(\`\${reply[0] ?? 0} \${reply[1] ?? 0};\`);
  });`;
}

const TRANSFERS = `
  const program = new Program(board, {
    state: { frame: [0, 0, 0, 0] as u8[] },
    devices: {
      eeprom: new I2cDevice(board.i2c0, { ${I2C}, address: 0x50, bufferSize: 4 }),
      radio: ${RAW_SPI},
    },
  });
  const { eeprom, radio } = program.devices;
  const WAKE: readonly u8[] = [0xAB, 0xCD];
  async function send(bytes: readonly u8[]): Promise<void> {
    const sent = await eeprom.write(bytes);
    log(sent.ok ? "sent" : sent.error);
    log(";");
  }
  program.watch("frame", (frame) => log(\`watched \${frame.join(" ")};\`));
  program.spawn(async () => {
    const more: u8[] = [1, 2, 3];
    await eeprom.write(WAKE);
    await eeprom.write([0x00, 0x10]);
    await send(WAKE);
    await send(more);
    await eeprom.write(more);
    await send([1, 2, 3, 4, 5]);
    await sleep(ms(20));
    const three: u8[] = [0, 0, 0];
    const got = await eeprom.writeRead([0x05], three);
    if (got.ok) log(\`\${three.join(" ")};\`);
    await eeprom.read(program.state.frame);
    await sleep(ms(1));
    log(\`\${program.state.frame[0] ?? 0} \${program.state.frame[3] ?? 0};\`);
    await sleep(ms(20));
    const lost = await eeprom.read(program.state.frame);
    if (!lost.ok) log(\`\${lost.error} \${program.state.frame[0] ?? 0};\`);
    await sleep(ms(20));
    const status = await eeprom.readReg(0x0F);
    if (status.ok) log(\`reg \${status.value};\`);
    await eeprom.writeReg(0x0F, 77);
    await sleep(ms(20));
    const four: u8[] = [0, 0, 0, 0];
    await radio.write(WAKE);
    await radio.transfer(more, four);
    log(\`swap \${four.join(" ")};\`);
    const two: u8[] = [0, 0, 0, 0].slice(0, 2);
    await radio.transfer(WAKE, two);
    log(\`swap \${two.join(" ")};\`);
  });`;

const HEAP_TRANSFERS = `
  const program = new Program(board, {
    state: { frame: [5, 6] as u8[], more: 40 as u8 },
    devices: { radio: ${RAW_SPI} },
  });
  const { radio } = program.devices;
  const shared: u8[] = [0, 0, 0];
  const queued: u8[] = [1, 2, 3];
  program.watch("frame", (frame) => log(\`frame \${frame.join(" ")};\`));
  program.spawn(async () => {
    await radio.transfer([7, 8, 9], shared);
    log(\`shared \${shared.slice(0, 4).join(" ")} of \${shared.length};\`);
  });
  program.spawn(async () => { await radio.write(queued); });
  program.spawn(async () => {
    await radio.write(program.state.frame);
    await sleep(ms(20));
    await radio.transfer([4, 3], program.state.frame);
  });
  program.spawn(async () => {
    for (let i: u8 = 0; i < program.state.more; i++) {
      shared.push(i);
      queued.push(i);
    }
    program.state.frame = [9];
  });`;

/** Functions that return the promise of a transfer, while another task replaces its array. */
const RETURNED_TRANSFERS: readonly (readonly [name: string, source: string, log: string])[] = [
  [
    "a state field",
    `const p = new Program(board, {
      state: { frame: [1, 2, 3, 4] as u8[] },
      devices: { eeprom: new I2cDevice(board.i2c0, { ${I2C}, address: 0x50 }) },
    });
    async function fill() { return p.devices.eeprom.read(p.state.frame); }
    p.spawn(async () => { log(\`\${(await fill()).ok} \${p.state.frame.length}\`); });
    p.spawn(async () => { p.state.frame = []; });`,
    "true 0",
  ],
  [
    "a field of a local object",
    `const p = new Program(board, { devices: { radio: ${RAW_SPI} } });
    const boxes = [{ buf: [0, 0] as u8[] }];
    async function swap() {
      const b = boxes[0]!;
      return p.devices.radio.transfer([1, 2], b.buf);
    }
    p.spawn(async () => { log(\`\${(await swap()).ok} \${boxes[0]!.buf.join(" ")}\`); });
    p.spawn(async () => { boxes[0] = { buf: [3] }; });`,
    "true 3",
  ],
  [
    "the array of an arrow function",
    `const p = new Program(board, {
      state: { frame: [5, 6] as u8[] },
      devices: { eeprom: new I2cDevice(board.i2c0, { ${I2C}, address: 0x50 }) },
    });
    const fill = () => p.devices.eeprom.read(p.state.frame);
    p.spawn(async () => { log(\`\${(await fill()).ok} \${p.state.frame.length}\`); });
    p.spawn(async () => { p.state.frame = []; });`,
    "true 0",
  ],
];

const TWO_FLUSHES = `
  const program = new Program(board, { devices: { lcd: ${ST7789_ON_SPI0} } });
  const { lcd } = program.devices;
  async function show(name: string): Promise<void> {
    for (let i: u8 = 0; i < 3; i++) {
      const shown = await lcd.flush();
      log(shown.ok ? name : shown.error);
    }
  }
  program.spawn(async () => show("a"));
  program.spawn(async () => show("b"));`;

function endlessFlush(lcd: string): string {
  return `
  const program = new Program(board, { devices: { lcd: ${lcd}, radio: ${RAW_SPI} } });
  const { lcd, radio } = program.devices;
  program.spawn(async () => { while (true) await lcd.flush(); });
  program.spawn(async () => {
    for (let i: u8 = 0; i < 20; i++) {
      const sent = await radio.write([0xA5, i]);
      log(sent.ok ? "+" : sent.error);
    }
  });`;
}

const NANO_I2C = "sda: board.pins.A4, scl: board.pins.A5";
const NANO_SPI = "sck: board.pins.D13, mosi: board.pins.D11";

const NANO_SENSORS = `
  const program = new Program(board, {
    devices: {
      radar: new LD2410C(board.uart0, { tx: board.pins.D1, rx: board.pins.D0 }),
      door: new In(board.pins.D2, HIGH),
      relay: new Out(board.pins.D3),
      scale: new HX711(board.pins.D4, board.pins.D5, { gain: 64 }),
      fan: new Motor({ in1: board.pins.D9, in2: board.pins.D10 }),
      battery: new INA226(board.i2c0, { ${NANO_I2C} }),
      rails: new INA3221(board.i2c0, { ${NANO_I2C}, address: 0x41 }),
      knob: new MT6701(board.i2c0, { ${NANO_I2C} }),
      wheel: new AS5600(board.i2c0, { ${NANO_I2C} }),
      oled: new SSD1306(board.i2c0, { ${NANO_I2C}, width: 72, height: 40 }),
    },
  });
  const { radar, door, relay, scale, fan, battery, rails, knob, wheel, oled } = program.devices;
  program.on(door.change, (isHigh) => relay.write(isHigh));
  program.spawn(async () => {
    await oled.init();
    await scale.tare();
    while (true) {
      const seen = await radar.read();
      const load = await scale.read();
      const power = await battery.read();
      const rail = await rails.read(3);
      const angle = await knob.read();
      const turn = await wheel.read();
      if (seen.ok && load.ok) fan.drive(seen.value.movingEnergy / 100 - load.value);
      if (power.ok && rail.ok) oled.canvas.text(0, 0, power.value.busVolts > rail.value.busVolts ? "A" : "B");
      if (angle.ok && turn.ok) oled.canvas.pixel(angle.value.raw % 72, turn.value.raw % 40);
      await oled.flush();
      await sleep(ms(50));
    }
  });`;

const NANO_BUSES = `
  const program = new Program(board, {
    devices: {
      lcd: new GC9A01(board.spi0, { ${NANO_SPI}, cs: board.pins.D10, dc: board.pins.D9, width: 16, height: 16 }),
      radio: new SpiDevice(board.spi0, { ${NANO_SPI}, miso: board.pins.D12, cs: board.pins.D7 }),
      eeprom: new I2cDevice(board.i2c0, { ${NANO_I2C}, address: 0x50 }),
    },
  });
  const { lcd, radio, eeprom } = program.devices;
  const WAKE: readonly u8[] = [0xAB, 0xCD];
  async function send(bytes: readonly u8[]): Promise<void> { await eeprom.write(bytes); }
  program.spawn(async () => {
    const reply: u8[] = [0, 0];
    await lcd.init();
    lcd.canvas.fillRect(0, 0, 16, 16, rgb565(255, 0, 0));
    await lcd.flush();
    await radio.transfer(WAKE, reply);
    await send(WAKE);
    await send(reply);
  });`;

/** A pico with these devices, of which the one before \`//!\` is the wrong one. */
function devices(...entries: readonly string[]): string {
  const named = entries.map((entry, index) => `d${index}: ${entry},`);
  return `const p = new Program(board, { devices: {\n${named.join("\n")} //!\n} });`;
}

const TWO_PIN = (in1: string, in2: string): string =>
  `new Motor({ in1: board.pins.${in1}, in2: board.pins.${in2} })`;

interface Rejection {
  readonly code: string;
  readonly board?: BoardId;
  readonly source: string;
}

const RADIO = `const p = new Program(board, { devices: { radio: ${RAW_SPI} } });\n`;

/** The line that ends with \`//!\` is the one to be reported. */
const REJECTIONS: Readonly<Record<string, Rejection>> = {
  "a raw device without cs on the bus of a display": {
    code: "PIN_CONFLICT",
    source: devices(GC9A01_ON_SPI0, `new SpiDevice(board.spi0, { ${SPI} })`),
  },
  "a display without cs on the bus of a raw device": {
    code: "PIN_CONFLICT",
    source: devices(RAW_SPI, `new GC9A01(board.spi0, { ${SPI}, dc: board.pins.GP21 })`),
  },
  "two miso pins on one bus": {
    code: "BUS_PIN",
    source: devices(
      RAW_SPI,
      `new SpiDevice(board.spi0, { ${SPI}, miso: board.pins.GP4, cs: board.pins.GP22 })`,
    ),
  },
  "the miso pin of another bus": {
    code: "BUS_PIN",
    source: devices(`new SpiDevice(board.spi0, { ${SPI}, miso: board.pins.GP12 })`),
  },
  "the cs pin of a display on another bus": {
    code: "BUS_PIN",
    source: devices(`new GC9A01(board.spi0, { ${SPI}, cs: board.pins.GP13, dc: board.pins.GP21 })`),
  },
  "one cs for two devices": {
    code: "PIN_CONFLICT",
    source: devices(RAW_SPI, `new SpiDevice(board.spi0, { ${SPI}, cs: board.pins.GP20 })`),
  },
  "a radar on the UART of another device": {
    code: "PIN_CONFLICT",
    source: devices(
      "new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1 })",
      "new LD2410C(board.uart0, { tx: board.pins.GP12, rx: board.pins.GP13 })",
    ),
  },
  "a motor on the SS pin of an arduino-nano that uses SPI": {
    code: "PIN_CONFLICT",
    board: "arduino-nano",
    source: devices(
      `new SpiDevice(board.spi0, { ${NANO_SPI}, cs: board.pins.D7 })`,
      TWO_PIN("D9", "D10"),
    ),
  },
  "in1 of a two-pin motor without PWM": {
    code: "PWM_CONFLICT",
    board: "arduino-nano",
    source: devices(TWO_PIN("D7", "D9")),
  },
  "in2 of a two-pin motor without PWM": {
    code: "PWM_CONFLICT",
    board: "arduino-nano",
    source: devices(TWO_PIN("D9", "D7")),
  },
  "both pins of a motor on one PWM channel": {
    code: "PWM_CONFLICT",
    source: devices(TWO_PIN("GP0", "GP16")),
  },
  "in2 of a motor on the PWM slice of a servo": {
    code: "PWM_CONFLICT",
    source: devices("new Servo(board.pins.GP2)", TWO_PIN("GP4", "GP3")),
  },
  "in2 of a motor as one LEDC channel too many": {
    code: "PWM_CONFLICT",
    board: "esp32-c3",
    source: devices(
      TWO_PIN("GPIO0", "GPIO1"),
      TWO_PIN("GPIO2", "GPIO3"),
      TWO_PIN("GPIO4", "GPIO5"),
      TWO_PIN("GPIO6", "GPIO7"),
    ),
  },
  "the radio LED as a digital input": {
    code: "INPUT_UNSUPPORTED",
    board: "picow",
    source: devices("new In(board.pins.WL_LED)"),
  },
  "a readonly array to read into": {
    code: "UNSUPPORTED",
    source: `${RADIO}const FIXED: readonly u8[] = [0, 0];
      p.spawn(async () => { await p.devices.radio.transfer([1, 2], FIXED as u8[]); }); //!`,
  },
  "a literal to read into": {
    code: "UNSUPPORTED",
    source: `${RADIO}p.spawn(async () => { await p.devices.radio.transfer([1, 2], [0, 0]); }); //!`,
  },
  "a state array that a handler can replace during a transfer": {
    code: "ARRAY_REPLACED",
    source: `const p = new Program(board, {
        state: { frame: [1, 2] as u8[] },
        devices: { radio: ${RAW_SPI} },
      });
      p.every(ms(5), () => { p.state.frame = [3, 4]; });
      p.spawn(async () => { await p.devices.radio.write(p.state.frame); }); //!`,
  },
  "numbers that are no bytes": {
    code: "NUMBER_RANGE",
    source: `${RADIO}const words: number[] = [1, 2000]; //!
      p.spawn(async () => { await p.devices.radio.write(words); });`,
  },
  ...Object.fromEntries(
    [
      `new SpiDevice(board.spi0, { ${SPI}, mode: 4 as 3 })`,
      `new I2cDevice(board.i2c0, { ${I2C}, address: 0x50, bufferSize: 0 })`,
      `new GC9A01(board.spi0, { ${SPI}, dc: board.pins.GP21, width: 241 })`,
      `new SSD1306(board.i2c0, { ${I2C}, width: 129, height: 64 })`,
      `new INA226(board.i2c0, { ${I2C}, shuntOhms: 0 })`,
      `new INA3221(board.i2c0, { ${I2C}, shunt3Ohms: -1 })`,
      "new HX711(board.pins.GP14, board.pins.GP15, { scale: 0 })",
      "new HX711(board.pins.GP14, board.pins.GP15, { gain: 100 as 128 })",
      "new LD2410C(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1, baud: 0 })",
      "new Out(board.pins.GP2, NONE as unknown as boolean)",
      "new Out(board.pins.GP2, 1 as unknown as boolean)",
      'new In(board.pins.GP3, "up" as unknown as typeof NONE)',
      "new In(board.pins.GP3, 1 as unknown as typeof NONE)",
    ].map((device) => [
      `an option out of range in ${device}`,
      { code: "DEVICE_OPTION", source: devices(device) },
    ]),
  ),
};

test.each(Object.entries(REJECTIONS))("rejects %s", async (_, { code, board = "pico", source }) => {
  const { diagnostics, output } = await compile({ board, source });
  const line = (PRELUDE + source).split("\n").findIndex((text) => text.endsWith("//!")) + 1;
  const own = diagnostics.filter((entry) => !entry.code.startsWith("TS"));
  expect(new Set(own.map((entry) => entry.code as string))).toEqual(new Set([code]));
  expect(own[0]).toMatchObject({ file: "main.ts", line, severity: "error" });
  expect(output).toBeUndefined();
});

test("warns when `log` and a radar share the USART of an arduino-nano", async () => {
  const source = `${devices("new LD2410C(board.uart0, { tx: board.pins.D1, rx: board.pins.D0 })")}
    p.spawn(async () => log("ready"));`;
  const { diagnostics, output } = await compile({ board: "arduino-nano", source });
  expect(diagnostics).toMatchObject([{ code: "PIN_CONFLICT", severity: "warning" }]);
  expect(output).toBeDefined();
});

test("lets an SPI device of an arduino-nano have the SS pin as its cs", async () => {
  const source = devices(`new SpiDevice(board.spi0, { ${NANO_SPI}, cs: board.pins.D10 })`);
  const { diagnostics, output } = await compile({ board: "arduino-nano", source });
  expect(diagnostics).toEqual([]);
  expect(output).toBeDefined();
});

/* ---- Generated C ---- */

const READ_FLASH_SPY = `void spy_read_flash(void *to, const void *from, size_t size);
#undef PANIO_READ_FLASH
#define PANIO_READ_FLASH spy_read_flash`;

interface HarnessedApp extends App {
  /** The C harness in this folder. */
  readonly harness: string;
  readonly spies?: readonly string[];
  readonly defines?: readonly string[];
  readonly allocator?: string;
}

describe("generated C11", () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), "panio-stash-"));
  });

  afterAll(async () => {
    await rm(outDir, { recursive: true });
  });

  async function run(command: readonly string[]): Promise<string> {
    const child = Bun.spawn([...command], { cwd: ROOT, timeout: 30_000, stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    expect({ exitCode, stderr }, stdout).toEqual({ exitCode: 0, stderr: "" });
    return stdout;
  }

  /** Writes the C of a program, with the spies behind the headers that declare what they replace. */
  async function emit(app: App, spies: readonly string[] = []) {
    const { diagnostics, output, memory } = await compile(app);
    expect(diagnostics.filter(({ severity }) => severity === "error")).toEqual([]);
    const { header = "", source = "" } = output ?? {};
    const dir = await mkdtemp(join(outDir, `${app.board}-`));
    const include = '#include "panio_gen.h"';
    await Bun.write(join(dir, "panio_gen.h"), header);
    await Bun.write(join(dir, "app.c"), source.replace(include, [include, ...spies].join("\n")));
    return { dir, source, memory };
  }

  async function execute({ harness, spies, defines = [], allocator, ...app }: HarnessedApp) {
    const { dir, source } = await emit(app, spies);
    const binary = join(dir, "app");
    await run([
      "cc",
      ...[...WARNINGS, "-Os", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"],
      ...["-DPANIO_HOST_TEST", ...defines, ...INCLUDES, `-I${dir}`],
      ...["runtime/rt/panio_rt.c", allocator ?? "runtime/rt/panio_heap.c"],
      ...["test/runtime/mock_hal.c", `test/compiler/${harness}.c`, join(dir, "app.c")],
      ...["-o", binary, "-lm"],
    ]);
    return { source, stdout: await run([binary]) };
  }

  test("reads the sensors and drives the outputs of an iStash on a pico", async () => {
    await execute({
      board: "pico",
      source: SENSORS,
      harness: "stash-sensors",
      spies: [spy("now_us")],
    });
  });

  test.each([
    ["GC9A01", GC9A01_ON_SPI0, 0],
    ["ST7789", ST7789_ON_SPI0, 3],
  ])("lets a %s and a raw device take turns on one SPI bus", async (kind, lcd, mode) => {
    const { source } = await execute({
      board: "pico",
      source: panels(lcd),
      harness: "stash-panels",
      spies: ["spi_configure", "spi_write_async", "spi_transfer_async"].map(spy),
      defines: [`-DLCD_MODE=${mode}`],
    });
    const switches = [...source.matchAll(/#define PANIO_(\w+)_SHARED_BUS/gu)].map(
      ([, name]) => name,
    );
    expect(switches.toSorted()).toEqual([kind, "SPI_DEV"].toSorted());
  });

  test("sends arrays from flash and RAM, and fills arrays and watched state", async () => {
    await execute({
      board: "pico",
      source: TRANSFERS,
      harness: "stash-transfers",
      spies: [spy("i2c_write_async"), READ_FLASH_SPY],
    });
  });

  test.skipIf(!avr).each([
    ["sensors and outputs", NANO_SENSORS],
    ["SPI devices and raw transfers", NANO_BUSES],
  ])("compiles %s for an arduino-nano", async (_, source) => {
    const { dir, memory } = await emit({ board: "arduino-nano", source });
    expect(memory).toMatchObject({ sramLimitBytes: 2048, fits: true });
    await run([
      join(avr ?? "", "bin/avr-gcc"),
      ...["-mmcu=atmega328p", ...WARNINGS, "-Os", ...INCLUDES, `-I${dir}`],
      ...["-c", join(dir, "app.c"), "-o", join(dir, "app.o")],
    ]);
  });

  test("keeps arrays on the heap while the bus is busy", async () => {
    await execute({
      board: "pico",
      source: HEAP_TRANSFERS,
      heapBytes: 1024,
      harness: "stash-heap",
      allocator: "test/compiler/malloc-heap.c",
    });
  });

  test.each(RETURNED_TRANSFERS)("keeps %s for a returned transfer", async (_, source, log) => {
    const { stdout } = await execute({
      board: "pico",
      source,
      heapBytes: 1024,
      harness: "stash-returned",
      allocator: "test/compiler/malloc-heap.c",
    });
    expect(stdout).toBe(log);
  });

  const BUS_SPIES = ["spi_configure", "spi_write_async", "gpio_write"].map(spy);

  test("finishes one flush of an ST7789 before the next one starts", async () => {
    const app = { board: "pico", source: TWO_FLUSHES, harness: "stash-bus" } as const;
    const { stdout } = await execute({ ...app, spies: BUS_SPIES });
    expect([...stdout].toSorted().join("")).toBe("aaabbb");
  });

  test.each([
    ["GC9A01", GC9A01_ON_SPI0],
    ["ST7789", ST7789_ON_SPI0],
  ])("sends for a raw device while a %s flushes without a break", async (_, lcd) => {
    const app = { board: "pico", source: endlessFlush(lcd), harness: "stash-bus" } as const;
    const { stdout } = await execute({ ...app, spies: BUS_SPIES });
    expect(stdout).toBe("+".repeat(20));
  });

  test.each([
    ["alone", []],
    ["next to a display", [ST7789_ON_SPI0]],
  ])("compiles a raw SPI device %s that nothing uses", async (_, others) => {
    const { dir } = await emit({ board: "pico", source: devices(RAW_SPI, ...others) });
    const flags = [...WARNINGS, "-DPANIO_HOST_TEST", ...INCLUDES, `-I${dir}`];
    await run(["cc", ...flags, "-c", join(dir, "app.c"), "-o", join(dir, "app.o")]);
  });

  test("executes Out, In, Analog, Pulse and HIGH/LOW/NONE constants in C11", async () => {
    const source = `import { board } from "@0xp/panio/board";
import { HIGH, LOW, NONE } from "@0xp/panio/hal";
import { Analog, HIGH as HI, In, LOW as LO, NONE as NO_PULL, Out, Program, Pulse, log, ms, sleep } from "@0xp/panio/std";
const LEVELS = { hi: HI, lo: LO, none: NO_PULL };
const INITIAL = !LO;
function set(level = HIGH): boolean {
  return level;
}
const program = new Program(board, {
  state: { lit: LOW },
  devices: {
    outLo: new Out(board.pins.GP2, LOW),
    outHi: new Out(board.pins.GP3, INITIAL),
    outDef: new Out(board.pins.GP4),
    inLo: new In(board.pins.GP5, LEVELS.lo),
    inHi: new In(board.pins.GP6, LEVELS.hi),
    inNone: new In(board.pins.GP7, LEVELS.none),
    adc: new Analog(board.pins.GP27, { samples: 20 }),
    pulse: new Pulse(board.pins.GP0, { tickHz: 20, carrierHz: 25, idleLevel: HIGH }),
  },
});
const { outLo, outHi, outDef, inLo, inHi, inNone, adc, pulse } = program.devices;
const PULSE_WORDS = new Uint16Array([0x8005, 5]);
const rxBuf = new Uint16Array(4);
const lvl = HIGH;
program.when(() => inLo.active(), () => log("when-lo;"));
program.when(() => inHi.active(), () => log("when-hi;"));
program.on(inNone.rise, () => log(\`none \${inNone.read() === HIGH} \${inNone.active()};\`));
program.spawn(async () => {
  log(\`init \${outLo.value()} \${outHi.value()} \${outDef.value()};\`);
  log(\`in \${inLo.read()} \${inLo.active()} \${inHi.read()} \${inHi.active()} \${inNone.read()} \${inNone.active()};\`);
  let level = HIGH;
  level = LOW;
  program.state.lit = HIGH;
  log(\`widen \${program.state.lit} \${!program.state.lit} \${level} \${set()} \${set(LOW)};\`);
  outLo.write(lvl);
  outHi.write(LOW);
  outDef.toggle();
  log(\`out \${outLo.value()} \${outHi.value()} \${outDef.value()};\`);
  const sample = await adc.read();
  log(\`adc \${sample};\`);
  await program.until(() => inLo.active());
  log("until-lo;");
  await program.until(() => inHi.active());
  log("until-hi;");
  await sleep(ms(10));
  await pulse.tx(PULSE_WORDS);
  await sleep(ms(15));
  await pulse.rx({ idleTicks: 50, timeoutMs: 2 }, rxBuf, HIGH);
});`;
    await executeC11({
      board: "pico",
      source,
      harness: "test/compiler/pin-devices.c",
      spies: ["gpio_configure", "gpio_watch_edge"],
    });
  });
});
