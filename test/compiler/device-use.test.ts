import { expect, test } from "bun:test";
import { join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import { compileProject } from "#compiler";

import { compile } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import { ADXL345, Ble, BleCentral, Button, HIGH, HttpServer, ILI9486, In, LOW, MAX7219, NONE, NeoPixel, Program, RotaryEncoder, SSD1306, SdCard, UdpSocket, Wifi, decodeJpegToCanvas, log, ms, sec, sleep } from "@0xp/panio/std";
`;

const I2C = "sda: board.pins.GP4, scl: board.pins.GP5";
const SPI = "sck: board.pins.GP18, mosi: board.pins.GP19, cs: board.pins.GP17";
const SSD1306 = `new SSD1306(board.i2c0, { ${I2C}, width: 128, height: 64 })`;
const MAX7219 = `new MAX7219(board.spi0, { ${SPI} })`;
const ILI9486 = `new ILI9486(board.spi0, { ${SPI}, dc: board.pins.GP20, width: 16, height: 16 })`;
const PIXELS = "new NeoPixel(board.pins.GP2, 8)";
const BLE = `new Ble(board.ble, { name: "panio", service: "181a", characteristics: {
  on: { uuid: "ff01", type: "bool", write: true } } })`;

/** A program with `devices`, whose only task runs `body`. */
function app(devices: string, body = ""): string {
  const task = body && `program.spawn(async () => { const d = program.devices; ${body} });`;
  return `const program = new Program(board, { devices: { ${devices} } });\n${task}`;
}

type Case = readonly [name: string, board: BoardId, source: string];
type Warned = readonly [...Case, message: string];

async function check(board: BoardId, source: string) {
  const { diagnostics } = await compile({ board, source: PRELUDE + source });
  return diagnostics;
}

const INIT = "const ready = await d.oled.init(); if (!ready.ok) return;";
const JOIN = `const joined = await d.wifi.connect("home"); if (!joined.ok) return;`;
const MOUNT = "const mounted = await d.sd.mount(); if (!mounted.ok) return;";
const SD =
  "new SdCard(board.spi0, { sck: board.pins.GP18, mosi: board.pins.GP19, miso: board.pins.GP16, cs: board.pins.GP17 })";

test.each<Warned>([
  [
    "IGNORED_RESULT",
    "pico",
    app(`oled: ${SSD1306}`, "await d.oled.init(); await d.oled.flush();"),
    "`oled.init` can fail; check `ok` of its result before using `oled`, or ignore it on purpose with `const _ready = await d.oled.init();`",
  ],
  [
    "IGNORED_RESULT",
    "picow",
    app("wifi: new Wifi(board.wifi), udp: new UdpSocket(board.wifi)", `${JOIN} d.udp.bind();`),
    "`udp.bind` can fail; check `ok` of its result before using `udp`, or ignore it on purpose with `const _ready = d.udp.bind();`",
  ],
  [
    "FLOATING_INPUT",
    "pico",
    app("btn: new Button(board.pins.GP15, { debounceMs: 5 })"),
    '`btn` reads noise while nothing drives GP15; add `pull: "up"` for a switch to ground, or `pull: "none"` if the circuit has a resistor or always drives the pin',
  ],
  [
    "FLOATING_INPUT",
    "esp32",
    app("door: new In(board.pins.GPIO34)"),
    "`door` reads noise while nothing drives GPIO34, which has no pull resistors; pass `NONE` if the circuit has a resistor or always drives the pin",
  ],
  [
    "FLOATING_INPUT",
    "pico",
    app("door: new In(board.pins.GP14)"),
    "`door` reads noise while nothing drives GP14; pass `HIGH` or `LOW` to enable an internal pull, or `NONE` if the circuit has a resistor or always drives the pin",
  ],
  [
    "DEVICE_NOT_STARTED",
    "pico",
    app(`oled: ${SSD1306}`, "await d.oled.flush();"),
    "`oled` is used but never started; call `await d.oled.init()` first",
  ],
  [
    "DEVICE_NOT_STARTED",
    "pico",
    app(`oled: ${SSD1306}`, "const { init, flush } = d.oled; await flush();"),
    "`oled` is used but never started; call `await program.devices.oled.init()` first",
  ],
  [
    "IGNORED_RESULT",
    "picow",
    app(
      "wifi: new Wifi(board.wifi)",
      'await d.wifi.connect("home"); if (d.wifi.isApActive()) log("ap");',
    ),
    '`wifi.connect` can fail; check `ok` of its result before using `wifi`, or ignore it on purpose with `const _ready = await d.wifi.connect("...");`',
  ],
  [
    "DEVICE_NOT_STARTED",
    "pico",
    app(`tilt: new ADXL345(board.i2c0, { ${I2C} })`, "log((await d.tilt.read()).ok ? `y` : `n`);"),
    "`tilt` is used but never started; call `await d.tilt.init()` first",
  ],
  [
    "DEVICE_NOT_STARTED",
    "picow",
    app("wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi)", JOIN),
    "`server` does nothing because it is never started; call `await program.devices.server.start()` in a task",
  ],
  [
    "DEVICE_NOT_STARTED",
    "picow",
    app("wifi: new Wifi(board.wifi)", "log(d.wifi.ip());"),
    '`wifi` does nothing because it is never started; call `await program.devices.wifi.connect("...")` or `await program.devices.wifi.startAp("...")` in a task',
  ],
  [
    "DEVICE_NOT_STARTED",
    "picow",
    `${app(`ble: ${BLE}`)} program.on(program.devices.ble.chars.on.write, () => log("on"));`,
    "`ble` does nothing because it is never started; call `await program.devices.ble.startAdvertising()` in a task",
  ],
  [
    "NOT_SHOWN",
    "pico",
    app(`oled: ${SSD1306}`, `${INIT} d.oled.canvas.text(0, 0, "hi");`),
    "`oled` never shows this drawing; call `await d.oled.flush()` after it",
  ],
  [
    "NOT_SHOWN",
    "pico",
    app(`oled: ${SSD1306}`, `${INIT} decodeJpegToCanvas([255, 216], d.oled.canvas);`),
    "`oled` never shows this drawing; call `await d.oled.flush()` after it",
  ],
  [
    "NOT_SHOWN",
    "pico",
    `${app(`strip: ${PIXELS}`)} program.every(ms(250), () => { program.devices.strip.fill(9, 9, 9); });`,
    "`strip` never shows this drawing; call `await program.devices.strip.show()` after it, in an `async` function",
  ],
  [
    "NOT_SHOWN",
    "pico",
    app(
      `dots: ${MAX7219}`,
      "const ready = await d.dots.init(); if (ready.ok) d.dots.setRow(0, 0, 255);",
    ),
    "`dots` never shows this drawing; call `await d.dots.flush()` after it",
  ],
])("warns once: %s on %s", async (code, board, source, message) => {
  expect(await check(board, source)).toMatchObject([{ code, severity: "warning", message }]);
});

test("points at the call, the device or the drawing", async () => {
  const source = `const program = new Program(board, { devices: {
    oled: ${SSD1306},
    btn: new Button(board.pins.GP15),
    strip: ${PIXELS},
  } });
  program.spawn(async () => {
    await program.devices.oled.init();
    program.devices.strip.clear();
  });`;
  const found = (await check("pico", source)).map(({ code, line }) => [code, line - 2]);
  expect(found).toEqual([
    ["FLOATING_INPUT", 3],
    ["IGNORED_RESULT", 7],
    ["NOT_SHOWN", 8],
  ]);
});

test.each<Case>([
  [
    "a result that is kept on purpose",
    "pico",
    app(`oled: ${SSD1306}`, "const _ready = await d.oled.init(); await d.oled.flush();"),
  ],
  [
    "a loop that asks the device whether it worked",
    "picow",
    app(
      "wifi: new Wifi(board.wifi)",
      `while (!d.wifi.isConnected()) { await d.wifi.connect("home"); await sleep(sec(5)); }`,
    ),
  ],
  [
    "ignored results of repeated transfers",
    "pico",
    app(
      `sd: ${SD}`,
      `${MOUNT} while (true) { await d.sd.append("log", "x"); await sleep(sec(1)); }`,
    ),
  ],
  [
    "inputs with a pull, or with a reason for none",
    "pico",
    app(`a: new Button(board.pins.GP15, { pull: "none" }),
      b: new In(board.pins.GP14, LOW),
      c: new In(board.pins.GP11, HIGH),
      d: new In(board.pins.GP10, NONE),
      knob: new RotaryEncoder(board.pins.GP12, board.pins.GP13)`),
  ],
  [
    "a button that the board wires to a pad without pulls",
    "m5stickc-plus2",
    app("a: new Button(board.pins.BTN_A, { activeLow: true })"),
  ],
  [
    "a device that starts, draws and shows through aliases and helpers",
    "pico",
    `const oled = ${SSD1306};
     const program = new Program(board, { devices: { screen: oled } });
     const { canvas, flush } = program.devices.screen;
     const { screen: again } = program.devices;
     async function start(): Promise<boolean> { const ready = await again.init(); return ready.ok; }
     function draw(): void { canvas.circle(8, 8, 4); }
     async function show(): Promise<void> { await flush(); }
     program.spawn(async () => { if (await start()) { draw(); await show(); } });`,
  ],
  [
    "a panel that only shows a region",
    "pico",
    app(
      `lcd: ${ILI9486}`,
      "const r = await d.lcd.init(); if (r.ok) { d.lcd.canvas.clear(); await d.lcd.flushRegion(8, 8); }",
    ),
  ],
  [
    "a matrix that shows what was drawn when it starts",
    "pico",
    app(`dots: ${MAX7219}`, `d.dots.setRow(0, 0, 255); if (!(await d.dots.init()).ok) log("no");`),
  ],
  [
    "a matrix that starts again after each drawing",
    "pico",
    app(
      `dots: ${MAX7219}`,
      `while ((await d.dots.init()).ok) { d.dots.setRow(0, 0, 255); await sleep(sec(1)); }`,
    ),
  ],
  [
    "a method that is only named",
    "pico",
    app(`oled: ${SSD1306}`, `const { flush } = d.oled; log("off");`),
  ],
  [
    "a canvas that another display copies",
    "pico",
    app(
      `oled: ${SSD1306}, sprite: new SSD1306(board.i2c0, { ${I2C}, address: 0x3d, width: 16, height: 16 })`,
      `${INIT} d.sprite.canvas.clear(1); d.oled.canvas.blit(d.sprite.canvas, 0, 0); await d.oled.flush();`,
    ),
  ],
])("accepts %s", async (_, board, source) => {
  expect(await check(board, source)).toEqual([]);
});

test("gives advice that compiles when it is copied", async () => {
  const devices = `oled: ${SSD1306}, strip: ${PIXELS}, udp: new UdpSocket(board.wifi),
    radar: new BleCentral(board.ble), wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi)`;
  const run = async (statements: string) => {
    const found = await check(
      "picow",
      app(
        devices,
        `const display = d.oled; const { send } = d.udp; const { radar } = d;
         ${statements}
         await display.flush(); await send("10.0.0.1", 9, [1]);
         const value = new Uint8Array(1);
         await radar.read("180f", "2a19", value); d.strip.clear();`,
      ),
    );
    const advice = /`((?:const _ready = )?(?:await )?[\w.]+\(.*?\);?)`/gu;
    return found.map(({ message }) => [...message.matchAll(advice)].map(([, code]) => code));
  };
  const calls = [
    ['await program.devices.wifi.connect("...")', 'await program.devices.wifi.startAp("...")'],
    ["await program.devices.server.start()"],
    ["await display.init()"],
    ["program.devices.udp.bind()"],
    ["await radar.connect([1, 2, 3, 4, 5, 6])"],
    ["await d.strip.show()"],
  ];
  expect(await run("")).toEqual(calls);
  const ignored = calls.flat().slice(0, -1);
  const kept = ignored.map((call) => `const _ready = ${call};`);
  expect(await run(`await d.strip.show(); ${ignored.join("; ")};`)).toEqual(
    kept.map((code) => [code]),
  );
  const blocks = kept.map((code) => `{ ${code} }`);
  expect(await run(`await d.strip.show(); ${blocks.join(" ")}`)).toEqual([]);
});

test("reports only that a program does not fit", async () => {
  const strip = "strip: new NeoPixel(board.pins.D6, 1000)";
  const found = await check("arduino-nano", app(strip, "d.strip.fill(9, 9, 9);"));
  expect(found.map(({ code }) => code)).toEqual(["SRAM_OVERFLOW"]);
});

test("follows devices into a route and the modules it imports", async () => {
  const files = {
    "src/main.ts": `${PRELUDE}export const program = new Program(board, { devices: {
      oled: ${SSD1306}, strip: ${PIXELS},
      wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi),
    } });
    import { boot } from "./boot.ts";
    program.spawn(boot);`,
    "src/boot.ts": `import { log } from "@0xp/panio/std";
      import { program } from "./main.ts";
      const { oled, wifi, server } = program.devices;
      export async function boot(): Promise<void> {
        const ready = await oled.init();
        const joined = await wifi.connect("home");
        const started = await server.start();
        if (!ready.ok || !joined.ok || !started.ok) log("failed");
      }`,
    "src/api/draw.ts": `import { Response } from "@0xp/panio/std";
      import { program } from "../main.ts";
      const { oled, strip } = program.devices;
      export async function GET() {
        oled.canvas.clear();
        const shown = await oled.flush();
        strip.fill(1, 2, 3);
        return Response.json({ ok: shown.ok });
      }`,
  };
  const { diagnostics } = await compileProject({
    board: getBoard("picow"),
    entry: "src/main.ts",
    projectRoot: join(import.meta.dir, "virtual"),
    http: { prefix: "/api", routeFiles: ["draw.ts"], assets: [] },
    virtualFiles: files,
  });
  expect(diagnostics).toMatchObject([{ code: "NOT_SHOWN", file: "src/api/draw.ts", line: 7 }]);
});
