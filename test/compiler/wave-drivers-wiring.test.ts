import { describe, expect, test } from "bun:test";

import type { BoardId } from "#boards";
import { doctor } from "#builder";

import { type App, compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import { ADXL345, type Ds1307Time, AP33772S, AT24C32, BM8563, BMP085, DS1307, DigitalIn, DigitalOut, FT6336U, FUSB302, ILI9341, ILI9486, IP2363, IP2366, IP2368, IP2369, ITG3205, Led, MAX7219, MLX90393, MMC5603, Motor, MPU6500, MPU6886, MPU9250, MPU9255, NeoPixel, Program, QMC5883L, RC522, SSD1680, ST7735S, SW2303, Servo, ShiftIn, ShiftOut, XPT2046, hz, log, ms, rgb565, sleep } from "@0xp/panio/std";
import type { f32, u16, u8 } from "@0xp/panio/hal";
`;

const I2C = "sda: board.pins.GP4, scl: board.pins.GP5";
const SPI = "sck: board.pins.GP18, mosi: board.pins.GP19";
const MISO = "miso: board.pins.GP16";
const PANEL = `${SPI}, cs: board.pins.GP17, dc: board.pins.GP21, rst: board.pins.GP22`;

/** Logs whether `call` worked as `name`. */
function step(name: string, call: string): string {
  return `const ${name} = await d.${call}; log(${name}.ok ? "${name};" : ${name}.error);`;
}

/** Logs `fields` of what `call` reads. */
function reading(call: string, ...fields: readonly string[]): string {
  const shown = fields.map((field) => `\${seen.value.${field}}`).join(" ");
  return `const seen = await d.${call}; if (seen.ok) log(\`${shown};\`); else log(seen.error);`;
}

interface Wired {
  readonly device: string;
  /** Calls every method of the device `d`. */
  readonly body: string;
  readonly defines?: Readonly<Record<string, string>>;
  readonly log: string;
  /** Transfers in the order that the device sends them, others may come between them. */
  readonly sent?: readonly string[];
}

const FIXED = (...axes: readonly string[]) => axes.map((axis) => `${axis}.toFixed(2)`);

const MOTION_REGS =
  "[0x3b]=0x40,[0x3d]=0x20,[0x3f]=0xc0,[0x41]=0,[0x43]=2,[0x44]=0x8f,[0x45]=1,[0x46]=6,[0x47]=0xff,[0x48]=0x7d";
const MOTION = FIXED("ax", "ay", "az", "gx", "gy", "gz", "tempC");
const COMPASS = FIXED("mx", "my", "mz");

function motion(kind: string, id: string, isCompass = false): Wired {
  const compass = ",[0x00]=0x48,[0x10]=128,128,128,[0x02]=1,100,0,200,0,0x9c,0xff";
  return {
    device: `new ${kind}(board.i2c0, { ${I2C} })`,
    body: step("init", "init()") + reading("read()", ...MOTION, ...(isCompass ? COMPASS : [])),
    defines: { REGS: `[0x75]=${id},${MOTION_REGS}${isCompass ? compass : ""}` },
    log: "",
  };
}

const CHARGER_REGS = "[0x31]=0x68,0x40,[0x50]=0x39,0x30,0x20,0x4e,[0x6e]=0x33,7,0x19,4";
const CHARGER_FIELDS = [
  ...["batteryMv", "busMv", "batteryMa", "busMa"],
  ...["charging", "discharging", "fastCharge"],
];

/** Packets of USB power delivery with the token and the CRC around them. */
const GOOD_CRC = "0xe0,0x61,1,0,0,0,0";
const TWO_OFFERS = "0xe0,0x61,0x31,0x2c,0x91,1,0,0,0,0,0xc0,0xc8,0xd0,2,0,1,2,3,4";
const ONE_OFFER = "0xe0,0x61,0x11,0x2c,0x91,1,0,1,2,3,4";
const ACCEPTED = "0xe0,0x63,1,1,2,3,4,0xe0,0x66,3,1,2,3,4";

/** The pixels of a small panel that is all red. */
const RED = `17 ${"f800".repeat(32)}`;

const DEVICES: Readonly<Record<string, Wired>> = {
  ST7735S: {
    device: `new ST7735S(board.spi0, { ${PANEL}, width: 8, height: 4, xOffset: 2, yOffset: 1, bgr: true })`,
    body: `${step("init", "init()")} d.canvas.fillRect(0, 0, 8, 4, rgb565(255, 0, 0)); ${step("flush", "flush()")}`,
    log: "init;flush;",
    sent: ["17 c8", "17 00020009", "17 00010004", RED],
  },
  ILI9341: {
    device: `new ILI9341(board.spi0, { ${PANEL}, width: 8, height: 4 })`,
    body: `${step("init", "init()")} d.canvas.fillRect(0, 0, 8, 4, rgb565(255, 0, 0)); ${step("flush", "flush()")}`,
    log: "init;flush;",
    sent: ["17 00000007", "17 00000003", RED],
  },
  ILI9486: {
    device: `new ILI9486(board.spi0, { ${PANEL}, width: 8, height: 4 })`,
    body: `${step("init", "init()")} d.canvas.fillRect(0, 0, 8, 4, rgb565(255, 0, 0)); ${step("flush", "flush()")}
      ${step("region", "flushRegion(16, 100)")} ${step("outside", "flushRegion(313, 0)")}`,
    log: "init;flush;region;invalid_region",
    sent: [
      "17 0000000000000007",
      "17 0000000000000003",
      RED,
      "17 0000001000000017",
      "17 0000006400000067",
    ],
  },
  "ILI9486 on 8 bits": {
    device: `new ILI9486(board.spi0, { ${PANEL}, width: 8, height: 4, busMode: "spi8" })`,
    body: `${step("init", "init()")} d.canvas.fillRect(0, 0, 8, 4, rgb565(255, 0, 0)); ${step("flush", "flushRegion(16, 100)")}`,
    log: "init;flush;",
    sent: ["17 00100017", "17 00640067", `17 ${"f80000".repeat(8)}`],
  },
  SSD1680: {
    device: `new SSD1680(board.spi0, { ${PANEL}, busy: board.pins.GP20, width: 8, height: 8 })`,
    body: `${step("init", "init()")} d.canvas.pixel(0, 0); ${step("flush", "flush()")} ${step("sleep", "sleep()")}`,
    log: "init;flush;sleep;",
    sent: ["17 070000", "17 00000700", "17 7fffffffffffffff"],
  },
  MAX7219: {
    device: `new MAX7219(board.spi0, { ${SPI}, cs: board.pins.GP17, cascaded: 2, intensity: 7 })`,
    body: `${step("init", "init()")} d.clear(); d.setRow(1, 2, 0x81); d.setPixel(0, 0, true); d.setPixel(-1, 0, true);
      ${step("flush", "flush()")} ${step("bright", "setIntensity(9)")} ${step("off", "setShutdown(true)")}`,
    log: "init;flush;bright;off;",
    sent: ["17 0a070a07", "17 01000180", "17 03810300", "17 0a090a09", "17 0c000c00"],
  },
  XPT2046: {
    device: `new XPT2046(board.spi0, { ${SPI}, ${MISO}, cs: board.pins.GP17, irq: board.pins.GP20, pressureThreshold: 4095 })`,
    body: reading("read()", "touched", "rawX", "rawY", "pressure"),
    defines: { MISO: "0,0x40,0" },
    log: "true 2048 2048 4095;",
  },
  RC522: {
    device: `new RC522(board.spi0, { ${SPI}, ${MISO}, cs: board.pins.GP17, rst: board.pins.GP22 })`,
    body:
      step("init", "init()") +
      reading("readUid()", "present", "uidLen", "uid0", "uid1", "uid2", "uid3"),
    defines: { MISO: "0,0x20,2,0" },
    log: "init;false 0 0 0 0 0;",
    sent: ["17 82ee00"],
  },
  DS1307: {
    device: `new DS1307(board.i2c0, { ${I2C} })`,
    body: `${reading("read()", "year", "month", "day", "hours", "minutes", "seconds", "halted")}
      ${step("set", "set({ year: 2026, month: 12, day: 28, hours: 13, minutes: 45, seconds: 9 })")}
      ${step("write", "writeRam(2, [7, 8, 9])")}
      const back: u8[] = [0, 0]; ${step("read", "readRam(3, back)")} log(back.join(" "));`,
    defines: { REGS: "0xD9,0x58,0x23,0x02,0x29,0x02,0x24" },
    log: "2024 2 29 23 58 59 true;set;write;read;8 9",
    sent: ["104 000945130228122600"],
  },
  BM8563: {
    device: `new BM8563(board.i2c0, { ${I2C} })`,
    body: `${step("init", "init()")}
      ${reading("read()", "year", "month", "day", "hour", "minute", "second", "dayOfWeek", "voltageLow")}
      ${step("set", "set({ year: 2026, month: 12, day: 27, hour: 13, minute: 45, second: 9 })")}`,
    defines: { REGS: "[2]=0xD9,0xD8,0xE3,0xF1,0xFB,0x72,0x26" },
    log: "init;2026 12 31 23 58 59 3 true;set;",
    sent: ["81 0209451327001226"],
  },
  AT24C32: {
    device: `new AT24C32(board.i2c0, { ${I2C}, address: 0x57, bufferSize: 4 })`,
    body: `${step("write", "write(30, [1, 2, 3, 4, 5, 6, 7])")}
      const back: u8[] = [0, 0, 0, 0, 0]; ${step("read", "read(31, back)")} log(back.join(" "));
      ${step("put", "writeByte(0x0fff, 99)")} ${step("past", "readByte(0x1000)")}
      const last = await d.readByte(0x0fff); if (last.ok) log(\` \${last.value}\`);`,
    defines: { ADDRESS_BYTES: "2" },
    log: "write;read;2 3 4 5 6put;invalid_address 99",
    sent: ["87 001e0102", "87 002003040506", "87 002407"],
  },
  MMC5603: {
    device: `new MMC5603(board.i2c0, { ${I2C} })`,
    body: reading("read()", ...FIXED("xUt", "yUt", "zUt")),
    defines: { REGS: "0x80,0x64,0x7f,0x9c,0x80,0,0,0,0x80,[0x18]=0x40,[0x39]=0x10" },
    log: "10.00 -10.00 0.05;",
  },
  MLX90393: {
    device: `new MLX90393(board.i2c0, { ${I2C} })`,
    body: reading("read()", ...FIXED("xUt", "yUt", "zUt", "tempC")),
    defines: { REGS: "[0x50]=0xb4,0xa4,0,100,0xff,0x9c,0,100" },
    log: "15.00 -15.00 24.20 25.00;",
  },
  MPU6500: { ...motion("MPU6500", "0x70"), log: "init;1.00 0.50 -1.00 5.00 2.00 -1.00 21.00;" },
  MPU6886: { ...motion("MPU6886", "0x19"), log: "init;1.00 0.50 -1.00 5.00 2.00 -1.00 25.00;" },
  MPU9250: {
    ...motion("MPU9250", "0x71", true),
    log: "init;1.00 0.50 -1.00 5.00 2.00 -1.00 21.00 15.00 30.00 -15.00;",
  },
  MPU9255: {
    ...motion("MPU9255", "0x73", true),
    log: "init;1.00 0.50 -1.00 5.00 2.00 -1.00 21.00 15.00 30.00 -15.00;",
  },
  FT6336U: {
    device: `new FT6336U(board.i2c0, { ${I2C} })`,
    body: step("init", "init()") + reading("read()", "touches", "x", "y", "x2", "y2"),
    defines: { REGS: "[2]=2,0x81,2,0x11,3,0,0,0x80,4,0x10,5,[0xa8]=0x11,[0xa3]=0x64" },
    log: "init;2 258 259 4 5;",
  },
  ADXL345: {
    device: `new ADXL345(board.i2c0, { ${I2C} })`,
    body: step("init", "init()") + reading("read()", ...FIXED("x", "y", "z")),
    defines: { REGS: "0xe5,[0x32]=100,0,0x9c,0xff,0,1" },
    log: "init;0.39 -0.39 1.00;",
  },
  QMC5883L: {
    device: `new QMC5883L(board.i2c0, { ${I2C} })`,
    body: step("init", "init()") + reading("read()", ...FIXED("xUt", "yUt", "zUt")),
    defines: { REGS: "30,0,60,0,0xe2,0xff" },
    log: "init;1.00 2.00 -1.00;",
  },
  ITG3205: {
    device: `new ITG3205(board.i2c0, { ${I2C} })`,
    body: step("init", "init()") + reading("read()", ...FIXED("gx", "gy", "gz", "tempC")),
    defines: { REGS: "[0x1b]=0xcc,0x70,0,115,0xff,0x8d,0,230" },
    log: "init;8.00 -8.00 16.00 35.00;",
  },
  BMP085: {
    device: `new BMP085(board.i2c0, { ${I2C} })`,
    body: step("init", "init()") + reading("read()", "temperatureC.toFixed(1)", "pressurePa"),
    defines: {
      REGS: "[0xd0]=0x55,[0xaa]=1,152,255,184,199,209,127,229,127,245,90,113,24,46,0,4,128,0,221,249,11,52,[0xf6]=108,250",
    },
    log: "init;15.0 82080;",
  },
  AP33772S: {
    device: `new AP33772S(board.i2c0, { ${I2C} })`,
    body: `${reading("readStatus()", "voltageMv", "currentMa", "tempC", "ready", "newPdo")}
      const pdos = await d.readPdoCount(); if (pdos.ok) log(\`\${pdos.value};\`);
      ${step("fixed", "requestFixed(2, 7)")} ${step("most", "requestFixed(1)")}
      ${step("pps", "requestPps(3, 8400)")} ${step("none", "requestFixed(14)")}`,
    defines: { REGS: "[1]=6,[0x11]=94,1,38,[0x21]=0x80,[0x33]=0xf9,[0x39]=0xc0" },
    log: "28000 24 38 true true;3;fixed;most;pps;invalid",
    sent: ["82 310027", "82 31001f", "82 31543f"],
  },
  FUSB302: {
    device: `new FUSB302(board.i2c0, { ${I2C} })`,
    body: `${step("init", "init()")}
      const cable = await d.detectCc(); if (cable.ok) log(\`cc\${cable.value};\`);
      const offers = await d.readCapabilities();
      if (offers.ok) {
        const list = offers.value;
        log(\`\${list.length} \`);
        for (const pdo of list) log(\`\${pdo.index} \${pdo.voltageMv} \${pdo.currentMa};\`);
      }
      ${step("request", "requestPdo(3, 1500)")}`,
    defines: { REGS: "[1]=0x9f", FIFO: `${GOOD_CRC},${TWO_OFFERS},${ACCEPTED}` },
    log: "init;cc2;2 1 5000 3000;3 9000 2000;request;",
    sent: ["34 431212121386421096580230ff14fea1"],
  },
  IP2368: {
    device: `new IP2368(board.i2c0, { ${I2C}, intPin: board.pins.GP7 })`,
    body: reading("read()", ...CHARGER_FIELDS),
    defines: { REGS: CHARGER_REGS },
    log: "12345 20000 1843 1049 true true true;",
  },
  IP2366: {
    device: `new IP2366(board.i2c0, { ${I2C} })`,
    body: reading("read()", ...CHARGER_FIELDS),
    defines: { REGS: CHARGER_REGS },
    log: "12345 20000 1843 1049 true true true;",
  },
  IP2363: {
    device: `new IP2363(board.i2c0, { ${I2C} })`,
    body: reading("read()", ...CHARGER_FIELDS),
    defines: { REGS: CHARGER_REGS },
    log: "12345 20000 1843 1049 true false true;",
  },
  IP2369: {
    device: `new IP2369(board.i2c0, { ${I2C} })`,
    body: reading("read()", ...CHARGER_FIELDS),
    defines: { REGS: "[0x31]=0x40" },
    log: "0 0 0 0 false false true;",
  },
  SW2303: {
    device: `new SW2303(board.i2c0, { ${I2C} })`,
    body: reading("read()", "busMv", "busMa", "protocol", "online"),
    defines: { REGS: "[1]=2,[6]=0xf7,[0x31]=75,[0x33]=20" },
    log: "9000 1000 7 true;",
  },
};

const SPIES = [
  ...["spi_configure", "spi_write_async", "spi_transfer_async"],
  ...["i2c_write_async", "i2c_write_read_async"],
];

function program(...devices: readonly string[]): string {
  const named = devices.map((device, index) => `d${index}: ${device},`).join("\n");
  return `${PRELUDE}const p = new Program(board, { devices: {\n${named}\n} });\n`;
}

/** A task for each device, which calls it `d`. */
function using(...devices: readonly Pick<Wired, "body" | "device">[]): string {
  const tasks = devices.map(
    ({ body }, index) => `p.spawn(async () => { const d = p.devices.d${index}; ${body} });`,
  );
  return program(...devices.map(({ device }) => device)) + tasks.join("\n");
}

interface Ran {
  readonly log: string;
  /** The cs pin or the I2C address and the bytes of each transfer. */
  readonly sent: readonly string[];
}

async function ran(app: Omit<App, "board">, defines?: Wired["defines"]): Promise<Ran> {
  const output = await execute({
    ...app,
    board: "pico",
    harness: "test/compiler/wave-wiring.c",
    spies: SPIES,
    ...(defines && { defines }),
  });
  const sent = output.split("\n");
  return { log: sent.pop() ?? "", sent };
}

test.each(Object.entries(DEVICES))(
  "runs every method of an %s",
  async (_, wired) => {
    const { log, sent } = await ran({ source: using(wired) }, wired.defines);
    expect(log).toBe(wired.log);
    expect(sent).toEqual(expect.arrayContaining([...(wired.sent ?? [])]));
  },
  15_000,
);

const SHIFT_PINS = "board.pins.GP10, board.pins.GP11";
const SHIFT_IN_PINS = "board.pins.GP13, board.pins.GP14, board.pins.GP15";

const DECLARED: readonly (readonly [name: string, device: string])[] = [
  ...Object.entries(DEVICES).map(([name, { device }]) => [name, device] as const),
  ["ShiftOut", `new ShiftOut(${SHIFT_PINS})`],
  ["ShiftIn", `new ShiftIn(${SHIFT_IN_PINS})`],
];

test.each(DECLARED)(
  "compiles an %s that nothing uses",
  async (_, device) => {
    await compiledC({ board: "pico", source: program(device) });
  },
  15_000,
);

/** The HAL of a pico sends one strip at a time, here for 2 ms, and prints its pin and its green. */
const ONE_STRIP = `__extension__ ({
  static uint32_t until;
  panio_err_t err = PANIO_ERR_BUSY;
  (void)(len);
  if (panio_hal_now_ms() >= until) {
    until = panio_hal_now_ms() + 2;
    err = PANIO_OK;
    __builtin_printf("%u:%u ", pin, buf[1]);
    panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task});
  }
  err;
})`.replaceAll("\n", " ");

test("shows two strips one after the other when both are due at once", async () => {
  const strips = ["GP2", "GP3"].map((pin) => `new NeoPixel(board.pins.${pin}, 2)`);
  const tasks = strips.map(
    (_, index) => `p.every(ms(20), async () => {
      const strip = p.devices.d${index};
      strip.fill(0, ${index + 5}, 0);
      await strip.show();
    });`,
  );
  const output = await execute({
    board: "pico",
    source: program(...strips) + tasks.join("\n"),
    harness: "test/compiler/arrays.c",
    spies: ["neopixel_write_async"],
    defines: { "spy_neopixel_write_async(pin, buf, len, order, task)": ONE_STRIP },
  });
  expect(output).toStartWith("2:5 3:6 2:5 3:6 ");
}, 15_000);

const OUTPUTS: readonly (readonly [device: string, method: string, values: readonly number[]])[] = [
  ["Led(board.pins.GP2)", "setBrightness", [0, 1e-60, 1e-40, 0.1, 0.333, 1]],
  ["Led(board.pins.GP2, { activeLow: true })", "setBrightness", [0, 1e-60, 0.25, 0.999, 1]],
  ["Servo(board.pins.GP2, { minUs: 1000, rangeDeg: 270 })", "write", [-5, 0, 133.3, 270, 400]],
  [
    "Motor({ in1: board.pins.GP4, in2: board.pins.GP5, inverted: true })",
    "drive",
    [0, 1e-60, 1e-40, 0.3, -0.25, 1, -1],
  ],
];

/** What the pins of the first device of a program get. */
const PIN_SPIES = {
  "spy_pwm_set_duty_u16(pin, duty)": '__builtin_printf("%u=%u ", pin, (unsigned)(duty))',
  "spy_gpio_write(pin, level)": '__builtin_printf("%u:%d ", pin, level)',
};

test.each(OUTPUTS)(
  "sets a %s with `%s` to the same for a constant as for a variable",
  async (device, method, values) => {
    const isOn = device.startsWith("Led") ? "log(`${d.isOn()} `);" : "";
    const outputs = ["constant", "variable"].map((kind) => {
      const calls = values.map((value) =>
        kind === "constant"
          ? `d.${method}(${value}); ${isOn}`
          : `p.state.value = ${value}; d.${method}(p.state.value); ${isOn}`,
      );
      return execute({
        board: "pico",
        source: `${PRELUDE}const p = new Program(board, {
          state: { value: 0.5 as f32 }, devices: { d: new ${device} },
        });
        p.spawn(async () => { const { d } = p.devices; ${calls.join("\n")} });`,
        harness: "test/compiler/arrays.c",
        spies: ["pwm_set_duty_u16", "gpio_write"],
        defines: PIN_SPIES,
      });
    });
    const [constant, variable] = await Promise.all(outputs);
    expect(constant).toBe(variable ?? "");
  },
  15_000,
);

/** The pins of an arduino-nano for those of the pico. */
const NANO_PINS: Readonly<Record<string, string>> = {
  ...{ GP4: "A4", GP5: "A5", GP7: "D6", GP16: "D12", GP17: "D10" },
  ...{ GP18: "D13", GP19: "D11", GP20: "D7", GP21: "D9", GP22: "D8" },
};

test.skipIf(!avr).each(Object.entries(DEVICES))(
  "compiles every method of an %s for an arduino-nano",
  async (_, wired) => {
    const source = using(wired).replace(/GP\d+/gu, (pin) => NANO_PINS[pin] ?? pin);
    await compiledC({ board: "arduino-nano", source }, avr);
  },
  15_000,
);

test.each([
  ["MPU6500", "panio_mpu6500_init", "panio_mpu6500_read"],
  ["MPU6886", "panio_mpu6886_init", "panio_mpu6886_read"],
  ["MPU9250", "panio_mpu9250_init", "panio_mpu9250_read"],
  ["MPU9255", "panio_mpu9255_init", "panio_mpu9250_read"],
])("calls the functions of an %s", async (kind, init, read) => {
  const { output } = await compile({ board: "pico", source: using(DEVICES[kind]!) });
  const called = [...(output?.source ?? "").matchAll(/(panio_mpu\d+_\w+)\(&/gu)];
  expect(new Set(called.map(([, name = ""]) => name))).toEqual(new Set([init, read]));
});

/* ---- Shared buses ---- */

interface Sharer {
  readonly kind: string;
  readonly cs: number;
  readonly device: string;
  readonly body: string;
}

/** A device that shares spi0 with others and only has `options` of its own. */
function sharer(kind: string, cs: number, options: string): Sharer {
  const device = `new ${kind}(board.spi0, { ${SPI}, cs: board.pins.GP${cs}, ${options} })`;
  return { kind, cs, device, body: DEVICES[kind]?.body ?? "" };
}

const TOUCH = sharer("XPT2046", 20, MISO);
const SHARED: Readonly<Record<string, readonly Sharer[]>> = {
  "an ILI9486, an XPT2046 and an RC522": [
    sharer("ILI9486", 17, "dc: board.pins.GP14, width: 8, height: 4"),
    TOUCH,
    sharer("RC522", 21, MISO),
  ],
  "an ST7735S, an ILI9341, an SSD1680 and a MAX7219": [
    sharer("ST7735S", 17, "dc: board.pins.GP14, width: 8, height: 4"),
    sharer("ILI9341", 21, "dc: board.pins.GP15, width: 8, height: 4"),
    sharer("SSD1680", 5, "dc: board.pins.GP13, busy: board.pins.GP12, width: 8, height: 8"),
    sharer("MAX7219", 22, "cascaded: 2"),
  ],
};
const SHARED_MISO = { MISO: "0,0x20,2,0" };

function sharedSwitches(source = ""): readonly (string | undefined)[] {
  return [...source.matchAll(/#define PANIO_(\w+)_SHARED_BUS/gu)].map(([, kind]) => kind);
}

test.each(Object.entries(SHARED))(
  "sends to %s on one bus what each of them gets alone",
  async (_, sharers) => {
    const together = await ran({ source: using(...sharers) }, SHARED_MISO);
    for (const own of sharers) {
      const alone = await ran({ source: using(own) }, SHARED_MISO);
      expect(together.sent.filter((line) => line.startsWith(`${own.cs} `))).toEqual([
        ...alone.sent,
      ]);
    }
  },
  30_000,
);

test.each(Object.entries(SHARED))(
  "configures the bus for each of %s, even if nothing uses them",
  async (_, sharers) => {
    const source = await compiledC({
      board: "pico",
      source: program(...sharers.map(({ device }) => device)),
    });
    expect(new Set(sharedSwitches(source))).toEqual(new Set(sharers.map(({ kind }) => kind)));
  },
  15_000,
);

/* ---- Arrays ---- */

const HEAPS = [
  ["without a heap", undefined],
  ["with a heap", 1024],
] as const;

/** The timer replaces the array of a call that is over at once, which is fine without a heap too. */
function shifting(options: string): string {
  return `${PRELUDE}
  const p = new Program(board, {
    state: { held: [0, 0] as u8[] },
    devices: {
      leds: new ShiftOut(${SHIFT_PINS}, { ${options} }),
      keys: new ShiftIn(${SHIFT_IN_PINS}, { ${options.replace(/latch: [\w.]+,/u, "")} }),
    },
  });
  const { leds, keys } = p.devices;
  const FONT: readonly u8[] = [0x5A, 0x01];
  function show(bytes: readonly u8[]): void { leds.write(bytes); }
  p.watch("held", (held) => log(\`held \${held.join(" ")};\`));
  p.every(ms(30), () => { p.state.held = [3, 4]; });
  p.spawn(async () => {
    leds.write(FONT);
    show(FONT);
    leds.writeByte(0xF0);
    log(\`\${keys.readByte()};\`);
    keys.read(p.state.held);
    leds.write(p.state.held);
    await sleep(ms(1));
  });`;
}

describe.each(HEAPS)("%s", (_, heapBytes) => {
  const heap = { ...(heapBytes !== undefined && { heapBytes }) };

  test.each([
    ["latch: board.pins.GP12,", "5a01 5a01 f0 b10f ", "177;held 177 15;held 3 4;"],
    ['bitOrder: "lsb"', "5a805a800fb10f", "141;held 141 240;held 3 4;"],
  ])(
    "shifts arrays out and in with %s",
    async (options, shifted, log) => {
      const stdout = await execute({
        ...{ board: "pico", source: shifting(options), ...heap },
        harness: "test/compiler/wave-shift.c",
        spies: ["gpio_write", "gpio_read"],
      });
      expect(stdout).toBe(`${shifted}\n${log}`);
    },
    15_000,
  );

  test("writes flash and RAM to an EEPROM and reads into watched state", async () => {
    const source = `${PRELUDE}
    const p = new Program(board, {
      state: { page: [0, 0, 0, 0, 0] as u8[] },
      devices: { rom: new AT24C32(board.i2c0, { ${I2C}, address: 0x50, bufferSize: 3 }) },
    });
    const { rom } = p.devices;
    const TABLE: readonly u8[] = [0xAB, 0xCD];
    async function save(at: u16, bytes: readonly u8[]): Promise<void> {
      const saved = await rom.write(at, bytes);
      log(saved.ok ? "saved;" : saved.error);
    }
    p.watch("page", (page) => log(\`page \${page.join(" ")};\`));
    p.spawn(async () => {
      const more: u8[] = [1, 2];
      await rom.write(0, TABLE);
      await save(2, TABLE);
      await save(3, more);
      await rom.read(0, p.state.page);
    });`;
    const { log } = await ran({ source, ...heap }, { ADDRESS_BYTES: "2" });
    expect(log).toBe("saved;saved;page 171 205 171 1 2;");
    const { output } = await compile({ board: "pico", source, ...heap });
    expect(output?.source).toContain(".tx_flash = true");
    expect(output?.source).toContain("->flags & PANIO_ARR_FLASH");
  }, 15_000);
});

test("moves arrays on the heap that grow while an EEPROM is busy", async () => {
  const source = `${PRELUDE}
  const p = new Program(board, {
    state: { page: [0, 0, 0, 0, 0] as u8[] },
    devices: { rom: new AT24C32(board.i2c0, { ${I2C}, address: 0x50, bufferSize: 2 }) },
  });
  const { rom } = p.devices;
  const into: u8[] = [0, 0, 0, 0, 0];
  const queued: u8[] = [6, 7, 8, 9];
  async function fill() { return rom.read(0, p.state.page); }
  p.spawn(async () => { await rom.read(0, into); log(\`\${into.slice(0, 6).join(" ")} of \${into.length};\`); });
  p.spawn(async () => { await rom.write(8, queued); });
  p.spawn(async () => { log(\`\${(await fill()).ok} \${p.state.page.length};\`); });
  p.spawn(async () => {
    for (let i: u8 = 0; i < 40; i++) { into.push(i); queued.push(i); }
    await sleep(ms(1));
    p.state.page = [];
  });`;
  const defines = { ADDRESS_BYTES: "2", REGS: "1,2,3,4,5" };
  const { log, sent } = await ran({ source, heapBytes: 1024 }, defines);
  expect(log).toBe("1 2 3 4 5 0 of 45;true 0;");
  expect(sent).toEqual(expect.arrayContaining(["80 00080607", "80 000a0809"]));
}, 15_000);

const TWO_LISTS = `await d.readCapabilities();
  const first = await d.readCapabilities();
  const second = await d.readCapabilities();
  if (first.ok && second.ok) {
    log(\`\${first.value.length} \${first.value[1]?.voltageMv ?? 0} \${second.value.length}\`);
  }`;

test("keeps the offers of a source on the heap while an FUSB302 reads others", async () => {
  const pd = { device: `new FUSB302(board.i2c0, { ${I2C} })`, body: TWO_LISTS };
  const { log } = await ran(
    { source: using(pd), heapBytes: 1024 },
    { FIFO: `${ONE_OFFER},${TWO_OFFERS},${ONE_OFFER}`, FREES_ALL: "1" },
  );
  expect(log).toBe("2 9000 1");
}, 15_000);

const FUSB = `new FUSB302(board.i2c0, { ${I2C} })`;
const OTHER_FUSB = `new FUSB302(board.i2c0, { ${I2C}, address: 0x23 })`;

test("lends the offers of each FUSB302 until the only task that reads them reads more", async () => {
  const source = `${program(FUSB, OTHER_FUSB)}
    p.spawn(async () => {
      const first = await p.devices.d0.readCapabilities();
      const second = await p.devices.d1.readCapabilities();
      await sleep(ms(20));
      if (first.ok && second.ok) log(\`\${first.value.length} \${second.value.length}\`);
    });
    p.spawn(async () => { await sleep(ms(500)); await p.devices.d1.detectCc(); });`;
  const { log } = await ran({ source }, { FIFO: `${ONE_OFFER},${TWO_OFFERS}` });
  expect(log).toBe("1 2");
}, 15_000);

test.each([
  ["FUSB302", "readCapabilities()"],
  ["AP33772S", "readPdoCount()"],
])(
  "tells why an %s cannot start to read",
  async (kind, call) => {
    const device = `new ${kind}(board.i2c0, { ${I2C} })`;
    const source = using({
      device,
      body: `const seen = await d.${call}; if (!seen.ok) log(seen.error);`,
    });
    const [timeout, bus] = await Promise.all(
      ["PANIO_ERR_TIMEOUT", "PANIO_ERR_BUS"].map((error) => ran({ source }, { I2C_ERROR: error })),
    );
    expect([timeout?.log, bus?.log]).toEqual(["timeout", "bus_error"]);
  },
  30_000,
);

/* ---- Diagnostics ---- */

interface Rejection {
  readonly code: string;
  readonly board?: BoardId;
  /** The line that ends with `//!` is the one to be reported. */
  readonly source: string;
}

/** A program with these devices, of which the last one is wrong. */
function wrong(...devices: readonly string[]): string {
  return program(...devices).replace(/,\n\} \}\);\n$/u, ", //!\n} });\n");
}

const NANO_SPI = "sck: board.pins.D13, mosi: board.pins.D11";
const SMALL = "dc: board.pins.GP14, width: 8, height: 4";

const REJECTIONS: Readonly<Record<string, Rejection>> = {
  "an ILI9486 without cs next to an XPT2046 and an RC522": {
    code: "PIN_CONFLICT",
    source: wrong(
      TOUCH.device,
      `new RC522(board.spi0, { ${SPI}, ${MISO}, cs: board.pins.GP21 })`,
      `new ILI9486(board.spi0, { ${SPI}, ${SMALL} })`,
    ),
  },
  "an XPT2046 with the cs of an ST7735S": {
    code: "PIN_CONFLICT",
    source: wrong(
      `new ST7735S(board.spi0, { ${SPI}, cs: board.pins.GP17, ${SMALL} })`,
      `new XPT2046(board.spi0, { ${SPI}, ${MISO}, cs: board.pins.GP17 })`,
    ),
  },
  "a latch on the SS pin of an arduino-nano that uses SPI": {
    code: "PIN_CONFLICT",
    board: "arduino-nano",
    source: wrong(
      `new MAX7219(board.spi0, { ${NANO_SPI}, cs: board.pins.D7 })`,
      "new ShiftOut(board.pins.D2, board.pins.D3, { latch: board.pins.D10 })",
    ),
  },
  ...Object.fromEntries(
    [
      "new DigitalOut(board.pins.D12)",
      "new ShiftOut(board.pins.D2, board.pins.D12)",
      "new IP2368(board.i2c0, { sda: board.pins.A4, scl: board.pins.A5, intPin: board.pins.D12 })",
    ].map((device) => [
      `an output on the MISO pin of an arduino-nano that uses SPI in ${device}`,
      {
        code: "PIN_CONFLICT",
        board: "arduino-nano",
        source: wrong(`new MAX7219(board.spi0, { ${NANO_SPI}, cs: board.pins.D7 })`, device),
      },
    ]),
  ),
  "the MISO pin of an arduino-nano as the cs of an SPI device": {
    code: "PIN_CONFLICT",
    board: "arduino-nano",
    source: wrong(`new MAX7219(board.spi0, { ${NANO_SPI}, cs: board.pins.D12 })`),
  },
  "a clock on the data pin of a ShiftIn": {
    code: "PIN_CONFLICT",
    source: wrong("new ShiftIn(board.pins.GP13, board.pins.GP13, board.pins.GP15)"),
  },
  "two chips with one address": {
    code: "I2C_ADDRESS_CONFLICT",
    source: wrong(`new DS1307(board.i2c0, { ${I2C} })`, `new MPU6500(board.i2c0, { ${I2C} })`),
  },
  "an MLX90393 at the address of the magnetometer in an MPU9250": {
    code: "I2C_ADDRESS_CONFLICT",
    source: wrong(`new MPU9250(board.i2c0, { ${I2C} })`, `new MLX90393(board.i2c0, { ${I2C} })`),
  },
  "the magnetometers of two chips on one bus": {
    code: "I2C_ADDRESS_CONFLICT",
    source: wrong(
      `new MPU9250(board.i2c0, { ${I2C} })`,
      `new MPU9255(board.i2c0, { ${I2C}, address: 0x69 })`,
    ),
  },
  "a state array that a timer can replace while an EEPROM fills it": {
    code: "ARRAY_REPLACED",
    source: `${PRELUDE}const p = new Program(board, {
      state: { page: [1, 2] as u8[] },
      devices: { rom: new AT24C32(board.i2c0, { ${I2C} }) },
    });
    p.every(ms(5), () => { p.state.page = [3, 4]; });
    p.spawn(async () => { await p.devices.rom.read(0, p.state.page); }); //!`,
  },
  "the offers of a source after an FUSB302 has read others, without a heap": {
    code: "BORROWED_TEXT",
    source: using({ device: FUSB, body: TWO_LISTS }),
  },
  "the offers of a source that another task can replace during a sleep, without a heap": {
    code: "BORROWED_TEXT",
    source: `${program(FUSB)}
      p.spawn(async () => {
        const offers = await p.devices.d0.readCapabilities();
        await sleep(ms(20));
        if (offers.ok) log(\`\${offers.value.length}\`); //!
      });
      p.every(ms(5), async () => { await p.devices.d0.readCapabilities(); });`,
  },
  ...Object.fromEntries(
    [
      `new ST7735S(board.spi0, { ${SPI}, dc: board.pins.GP21, xOffset: 5 })`,
      `new ST7735S(board.spi0, { ${SPI}, dc: board.pins.GP21, height: 163 })`,
      `new ILI9341(board.spi0, { ${SPI}, dc: board.pins.GP21, width: 241 })`,
      `new ILI9486(board.spi0, { ${SPI}, dc: board.pins.GP21, width: 321, height: 8 })`,
      `new SSD1680(board.spi0, { ${SPI}, dc: board.pins.GP21, busy: board.pins.GP20, width: 129 })`,
      `new MAX7219(board.spi0, { ${SPI}, cs: board.pins.GP17, cascaded: 9 })`,
      `new MAX7219(board.spi0, { ${SPI}, cs: board.pins.GP17, intensity: 16 })`,
      `new AT24C32(board.i2c0, { ${I2C}, bufferSize: 0 })`,
      `new BM8563(board.i2c0, { ${I2C}, address: 0x80 })`,
    ].map((device) => [
      `an option out of range in ${device}`,
      { code: "DEVICE_OPTION", source: wrong(device) },
    ]),
  ),
};

test.each(Object.entries(REJECTIONS))("rejects %s", async (_, rejection) => {
  const { code, board = "pico", source } = rejection;
  const { diagnostics, output } = await compile({ board, source });
  const own = diagnostics.filter((entry) => !entry.code.startsWith("TS"));
  expect(new Set(own.map((entry) => entry.code as string))).toEqual(new Set([code]));
  const line = source.split("\n").findIndex((text) => text.endsWith("//!")) + 1;
  if (line > 0) expect(own[0]).toMatchObject({ line, severity: "error" });
  expect(output).toBeUndefined();
});

test.each([
  [
    "an input beside SPI",
    'new DigitalIn(board.pins.D12, { pull: "none" })',
    `new MAX7219(board.spi0, { ${NANO_SPI}, cs: board.pins.D7 })`,
  ],
  ["an output without SPI", "new DigitalOut(board.pins.D12)", "new DigitalOut(board.pins.D11)"],
])("lets the MISO pin of an arduino-nano be %s", async (_, first, second) => {
  const { diagnostics } = await compile({ board: "arduino-nano", source: program(first, second) });
  expect(diagnostics).toEqual([]);
});

test("lets chips share a bus with an MPU9250 beside its magnetometer", async () => {
  const other = "sda: board.pins.GP2, scl: board.pins.GP3";
  const source = program(
    `new MPU9250(board.i2c0, { ${I2C} })`,
    `new MLX90393(board.i2c0, { ${I2C}, address: 0x0d })`,
    `new MPU6500(board.i2c0, { ${I2C}, address: 0x69 })`,
    `new MPU9255(board.i2c1, { ${other} })`,
  );
  const { diagnostics } = await compile({ board: "pico", source });
  expect(diagnostics).toEqual([]);
});
