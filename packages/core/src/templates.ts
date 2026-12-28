import path from "node:path";

import { type BoardManifest, getPinById } from "#boards";

import { DEFAULT_ENTRY } from "./config.ts";
import type { ResolvedPanioConfig } from "./define-config.ts";

export const TEMPLATE_IDS = [
  "empty",
  "blinker",
  "button",
  "ssd1306",
  "st7789",
  "api",
  "web-server",
] as const;

export type TemplateId = (typeof TEMPLATE_IDS)[number];

export type TemplateLayout = Pick<ResolvedPanioConfig, "entry" | "api">;

export const DEFAULT_LAYOUT: TemplateLayout = {
  entry: DEFAULT_ENTRY,
  api: { path: "src/api", static: "src/public", prefix: "/api" },
};

export interface TemplateInfo {
  readonly id: TemplateId;
  readonly label: string;
}

export interface TemplateFile {
  /** From the project root. */
  readonly path: string;
  readonly content: string;
}

interface I2cWiring {
  readonly bus: number;
  readonly sda: number;
  readonly scl: number;
}

interface OledConfig {
  readonly bus: number;
  readonly sda: string;
  readonly scl: string;
  readonly width: number;
  readonly height: number;
}

interface ButtonWiring {
  readonly pin: string;
  /** Pads without an internal pull rely on the resistor of the board. */
  readonly externalPullUp: boolean;
}

/** A pad limit that rules a pin out for its role in a template. */
type PadLimit = "inputOnly" | "noPull";

interface SpiDisplayPins {
  readonly sck: string;
  readonly mosi: string;
  readonly cs: string;
  readonly dc: string;
}

export const TEMPLATES: readonly TemplateInfo[] = [
  { id: "empty", label: "empty" },
  { id: "blinker", label: "blinker" },
  { id: "button", label: "button blinker" },
  { id: "ssd1306", label: "hello world ssd1306" },
  { id: "st7789", label: "hello world st7789" },
  { id: "api", label: "hello world api" },
  { id: "web-server", label: "web server" },
];

export const DEFAULT_TEMPLATE: TemplateId = "blinker";

const WIFI_TEMPLATES: ReadonlySet<TemplateId> = new Set(["api", "web-server"]);

export function isTemplateId(value: string): value is TemplateId {
  return (TEMPLATE_IDS as readonly string[]).includes(value);
}

export function supportsTemplate(template: TemplateId, { wireless }: BoardManifest): boolean {
  return !WIFI_TEMPLATES.has(template) || wireless.includes("wifi");
}

function pinName(board: BoardManifest, id: number): string {
  const found = board.pins.find((pin) => pin.id === id);
  if (found === undefined) {
    throw new Error(`pin ${id} not found on ${board.id}`);
  }
  return found.name;
}

function reservedPins({ buses, pinAliases, powerHoldPin }: BoardManifest): Set<number> {
  const [uart0] = buses.uart;
  const ids = [
    pinAliases["LED"],
    pinAliases["TX"],
    pinAliases["RX"],
    uart0?.pins.uart_tx[0],
    uart0?.pins.uart_rx[0],
    powerHoldPin,
  ];
  return new Set(ids.filter((id): id is number => id !== undefined));
}

function pickFrom(
  candidates: readonly number[],
  used: ReadonlySet<number>,
  preferredAvoid: ReadonlySet<number>,
): number {
  const free = candidates.filter((id) => !used.has(id));
  const picked = free.find((id) => !preferredAvoid.has(id)) ?? free[0];
  if (picked === undefined) {
    throw new Error("no free pin available for template");
  }
  return picked;
}

function pickGpioPin(board: BoardManifest, used: ReadonlySet<number>, limit: PadLimit): string {
  const gpios = board.pins
    .filter((pin) => pin.capabilities.includes("gpio") && !pin[limit])
    .map(({ id }) => id)
    .filter((id) => id !== board.powerHoldPin);
  return pinName(board, pickFrom(gpios, used, reservedPins(board)));
}

/** The I2C bus that the aliases of the board name, with their pins. */
function aliasedI2c({ buses, pinAliases }: BoardManifest): I2cWiring | undefined {
  const sda = pinAliases["OLED_SDA"] ?? pinAliases["SDA"];
  const scl = pinAliases["OLED_SCL"] ?? pinAliases["SCL"];
  if (sda === undefined || scl === undefined) {
    return undefined;
  }
  const bus = buses.i2c.find(
    ({ pins }) => pins.i2c_sda.includes(sda) && pins.i2c_scl.includes(scl),
  );
  return bus && { bus: bus.id, sda, scl };
}

function freeI2c(board: BoardManifest): I2cWiring {
  const [i2c0] = board.buses.i2c;
  if (i2c0 === undefined) {
    throw new Error(`${board.id} has no I2C bus`);
  }
  const avoid = reservedPins(board);
  const sda = pickFrom(i2c0.pins.i2c_sda, new Set(), avoid);
  return { bus: i2c0.id, sda, scl: pickFrom(i2c0.pins.i2c_scl, new Set([sda]), avoid) };
}

function oledConfig(board: BoardManifest): OledConfig {
  const { bus, sda, scl } = aliasedI2c(board) ?? freeI2c(board);
  if (board.pinAliases["OLED_SDA"] !== undefined && board.pinAliases["OLED_SCL"] !== undefined) {
    return { bus, sda: "OLED_SDA", scl: "OLED_SCL", width: 72, height: 40 };
  }
  return { bus, sda: pinName(board, sda), scl: pinName(board, scl), width: 128, height: 64 };
}

function pickSpiPins(board: BoardManifest): SpiDisplayPins {
  if (board.id === "m5stickc-plus2") {
    return { sck: "LCD_SCK", mosi: "LCD_MOSI", cs: "LCD_CS", dc: "LCD_DC" };
  }
  if (board.id === "esp32") {
    return { sck: "SCK", mosi: "MOSI", cs: "SS", dc: "GPIO21" };
  }
  return freeSpiPins(board);
}

function freeSpiPins(board: BoardManifest): SpiDisplayPins {
  const [spi0] = board.buses.spi;
  if (spi0 === undefined) {
    throw new Error(`${board.id} has no SPI bus`);
  }
  const avoid = reservedPins(board);
  const used = new Set<number>();
  const sckId = pickFrom(spi0.pins.spi_sck, used, avoid);
  used.add(sckId);
  const mosiId = pickFrom(spi0.pins.spi_mosi, used, avoid);
  used.add(mosiId);
  const csId = pickFrom(spi0.pins.spi_cs, used, avoid);
  used.add(csId);
  return {
    sck: pinName(board, sckId),
    mosi: pinName(board, mosiId),
    cs: pinName(board, csId),
    dc: pickGpioPin(board, used, "inputOnly"),
  };
}

function emptySource({ name }: BoardManifest): string {
  return [
    `import { board } from "@0xp/panio/board";`,
    `import { Program, log } from "@0xp/panio/std/core";`,
    ``,
    `const program = new Program(board, {});`,
    ``,
    `log("Hello from ${name}");`,
    ``,
  ].join("\n");
}

function blinkerSource({ name }: BoardManifest): string {
  return [
    `import { board } from "@0xp/panio/board";`,
    `import { Program, log, ms } from "@0xp/panio/std/core";`,
    `import { Led } from "@0xp/panio/std/led";`,
    ``,
    `const program = new Program(board, {`,
    `  state: { ledOn: false },`,
    `  devices: { led: new Led(board.pins.LED) },`,
    `});`,
    ``,
    `log("Hello from ${name}");`,
    ``,
    `program.every(ms(500), () => {`,
    `  program.state.ledOn = !program.state.ledOn;`,
    `});`,
    ``,
    `program.watch("ledOn", (ledOn) => {`,
    `  if (ledOn) {`,
    `    program.devices.led.on();`,
    `    log("led on");`,
    `  } else {`,
    `    program.devices.led.off();`,
    `    log("led off");`,
    `  }`,
    `});`,
    ``,
  ].join("\n");
}

const BUTTON_BODY = `program.on(program.devices.btn.press, () => {
  program.state.blinking = !program.state.blinking;
  if (!program.state.blinking) {
    program.state.ledOn = false;
    log("paused");
  } else {
    log("blinking");
  }
});

program.every(ms(500), () => {
  if (program.state.blinking) program.state.ledOn = !program.state.ledOn;
});

program.watch("ledOn", (ledOn) => {
  if (ledOn) program.devices.led.on();
  else program.devices.led.off();
});
`;

function buttonWiring(board: BoardManifest): ButtonWiring {
  const { BTN_A: onboard, LED: led } = board.pinAliases;
  if (onboard !== undefined) {
    return { pin: "BTN_A", externalPullUp: getPinById(board, onboard)?.noPull === true };
  }
  const used = new Set(led === undefined ? [] : [led]);
  return { pin: pickGpioPin(board, used, "noPull"), externalPullUp: false };
}

function buttonSource(board: BoardManifest): string {
  const { pin, externalPullUp } = buttonWiring(board);
  const pull = externalPullUp ? `pull: "none", activeLow: true` : `pull: "up"`;
  return [
    `import { board } from "@0xp/panio/board";`,
    `import { Program, log, ms } from "@0xp/panio/std/core";`,
    `import { Button } from "@0xp/panio/std/input";`,
    `import { Led } from "@0xp/panio/std/led";`,
    ``,
    `const program = new Program(board, {`,
    `  state: { blinking: true, ledOn: false },`,
    `  devices: {`,
    `    led: new Led(board.pins.LED),`,
    `    btn: new Button(board.pins.${pin}, { ${pull}, debounceMs: 25 }),`,
    `  },`,
    `});`,
    ``,
    `log("Hello from ${board.name}");`,
    ``,
    BUTTON_BODY,
  ].join("\n");
}

function ssd1306Source(board: BoardManifest): string {
  const { bus, sda, scl, width, height } = oledConfig(board);
  return [
    `import { board } from "@0xp/panio/board";`,
    `import { Program, log } from "@0xp/panio/std/core";`,
    `import { SSD1306 } from "@0xp/panio/std/drivers/ssd1306";`,
    ``,
    `const program = new Program(board, {`,
    `  devices: {`,
    `    oled: new SSD1306(board.i2c${bus}, {`,
    `      sda: board.pins.${sda},`,
    `      scl: board.pins.${scl},`,
    `      width: ${width},`,
    `      height: ${height},`,
    `    }),`,
    `  },`,
    `});`,
    ``,
    `program.spawn(async () => {`,
    `  const { oled } = program.devices;`,
    `  const ready = await oled.init();`,
    `  if (!ready.ok) {`,
    `    log("display init failed");`,
    `    return;`,
    `  }`,
    `  oled.canvas.clear();`,
    `  oled.canvas.text(${width === 72 ? 0 : 8}, ${height / 2 - 4}, "Hello world!");`,
    `  await oled.flush();`,
    `  log("Hello from ${board.name}");`,
    `});`,
    ``,
  ].join("\n");
}

function st7789Options(board: BoardManifest): string[] {
  const { sck, mosi, cs, dc } = pickSpiPins(board);
  // A 240×240 RGB565 framebuffer exceeds ESP-IDF's static DRAM region on LX6.
  const narrow = board.arch === "xtensa-lx6";
  const controls =
    board.id === "m5stickc-plus2"
      ? [`      rst: board.pins.LCD_RST,`, `      bl: board.pins.LCD_BL,`]
      : [];
  return [
    `      sck: board.pins.${sck},`,
    `      mosi: board.pins.${mosi},`,
    `      cs: board.pins.${cs},`,
    `      dc: board.pins.${dc},`,
    ...controls,
    ...(narrow ? [`      xOffset: 52,`, `      yOffset: 40,`] : []),
    `      width: ${narrow ? 135 : 240},`,
    `      height: 240,`,
  ];
}

function st7789Source(board: BoardManifest): string {
  return [
    `import { board } from "@0xp/panio/board";`,
    `import { Program, log } from "@0xp/panio/std/core";`,
    `import { ST7789 } from "@0xp/panio/std/drivers/st7789";`,
    `import { rgb565 } from "@0xp/panio/std/gfx";`,
    ``,
    `const program = new Program(board, {`,
    `  devices: {`,
    `    display: new ST7789(board.spi0, {`,
    ...st7789Options(board),
    `    }),`,
    `  },`,
    `});`,
    ``,
    `program.spawn(async () => {`,
    `  const { display } = program.devices;`,
    `  const ready = await display.init();`,
    `  if (!ready.ok) {`,
    `    log("display init failed");`,
    `    return;`,
    `  }`,
    `  display.canvas.clear(rgb565(0, 0, 0));`,
    `  display.canvas.text(24, 112, "Hello world!", rgb565(255, 255, 255));`,
    `  await display.flush();`,
    `  log("Hello from ${board.name}");`,
    `});`,
    ``,
  ].join("\n");
}

/** Starts the access point and the server, then logs the URL of `urlPath`. */
function serveTask({ name }: BoardManifest, urlPath: string): string {
  return `program.spawn(async () => {
  const { wifi, server } = program.devices;
  const ap = await wifi.startAp("panio-web", "panio1234");
  if (!ap.ok) {
    log(ap.error);
    return;
  }
  const started = await server.start();
  if (started.ok) log(\`Hello from ${name}: http://\${wifi.apIp()}${urlPath}\`);
  else log(started.error);
});
`;
}

function apiSource(board: BoardManifest, { api }: TemplateLayout): string {
  return `import { board } from "@0xp/panio/board";
import { Program, log } from "@0xp/panio/std/core";
import { HttpServer } from "@0xp/panio/std/http";
import { Wifi } from "@0xp/panio/std/wifi";

export const program = new Program(board, {
  devices: {
    wifi: new Wifi(board.wifi),
    server: new HttpServer(board.wifi),
  },
});

${serveTask(board, `${api.prefix}/hello`)}`;
}

const HELLO_ROUTE = `import { Response } from "@0xp/panio/std/http";

export function GET() {
  return Response.json({ message: "Hello world!" });
}
`;

function webServerSource(board: BoardManifest): string {
  return `import { board } from "@0xp/panio/board";
import { Program, log } from "@0xp/panio/std/core";
import { HttpServer } from "@0xp/panio/std/http";
import { Led } from "@0xp/panio/std/led";
import { Wifi } from "@0xp/panio/std/wifi";

export const program = new Program(board, {
  state: { ledOn: false },
  devices: {
    led: new Led(board.pins.LED),
    wifi: new Wifi(board.wifi),
    server: new HttpServer(board.wifi),
  },
});

program.watch("ledOn", (ledOn) => {
  if (ledOn) program.devices.led.on();
  else program.devices.led.off();
});

${serveTask(board, "")}`;
}

function statusRoute(routePath: string, entry: string): string {
  const relative = path.posix.relative(path.posix.dirname(routePath), entry);
  const specifier = relative.startsWith(".") ? relative : `./${relative}`;
  return `import { Response } from "@0xp/panio/std/http";

import { program } from ${JSON.stringify(specifier)};

export function GET() {
  return Response.json({ ledOn: program.state.ledOn });
}

export function POST() {
  program.state.ledOn = !program.state.ledOn;
  return Response.json({ ledOn: program.state.ledOn });
}
`;
}

function webServerPage({ name }: BoardManifest, prefix: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width" />
    <title>${name}</title>
    <style>
      body { font: 1.5rem system-ui; margin-top: 20vh; text-align: center; }
      button { font: inherit; padding: 0.5em 1em; }
    </style>
  </head>
  <body>
    <h1>${name}</h1>
    <p>LED: <output></output></p>
    <button>Toggle</button>
    <script type="module">
      const show = async (response) => {
        const { ledOn } = await (await response).json();
        document.querySelector("output").textContent = ledOn ? "on" : "off";
      };
      document.querySelector("button").onclick = () =>
        show(fetch("${prefix}/status", { method: "POST" }));
      show(fetch("${prefix}/status"));
    </script>
  </body>
</html>
`;
}

function webServerFiles(
  board: BoardManifest,
  { entry, api }: TemplateLayout,
): readonly TemplateFile[] {
  const routePath = `${api.path}/status/route.ts`;
  return [
    { path: routePath, content: statusRoute(routePath, entry) },
    { path: `${api.static}/index.html`, content: webServerPage(board, api.prefix) },
  ];
}

function emptyTest({ name }: BoardManifest): string {
  return [
    `import { expect, test } from "bun:test";`,
    `import { startSimProject } from "@0xp/panio/hal-sim";`,
    ``,
    `test("boots and logs startup message", async () => {`,
    `  const sim = await startSimProject({ projectRoot: import.meta.dir + "/..", clock: "stepped", watch: false });`,
    `  try {`,
    `    const snap = await sim.snapshot();`,
    `    expect(snap.logs.map((entry) => entry.message)).toContain("Hello from ${name}");`,
    `  } finally {`,
    `    await sim.stop();`,
    `  }`,
    `});`,
    ``,
  ].join("\n");
}

function blinkerTest(): string {
  return [
    `import { expect, test } from "bun:test";`,
    `import { startSimProject } from "@0xp/panio/hal-sim";`,
    ``,
    `test("blinks the LED every 500 ms", async () => {`,
    `  const sim = await startSimProject({ projectRoot: import.meta.dir + "/..", clock: "stepped", watch: false });`,
    `  try {`,
    `    await sim.send({ type: "step", ms: 500 });`,
    `    expect((await sim.snapshot()).logs.map((entry) => entry.message)).toContain("led on");`,
    ``,
    `    await sim.send({ type: "step", ms: 500 });`,
    `    expect((await sim.snapshot()).logs.map((entry) => entry.message)).toContain("led off");`,
    `  } finally {`,
    `    await sim.stop();`,
    `  }`,
    `});`,
    ``,
  ].join("\n");
}

/** The simulator has no external resistors, so the test raises the pin like the one on the board. */
function pullUpSteps(pin: string): readonly string[] {
  return [
    `    await sim.send({ type: "setPin", pin: "${pin}", high: true });`,
    `    await sim.send({ type: "step", ms: 50 });`,
    `    expect((await sim.snapshot()).logs.map((entry) => entry.message)).not.toContain("paused");`,
    ``,
  ];
}

function buttonTest(board: BoardManifest): string {
  const { pin, externalPullUp } = buttonWiring(board);
  return [
    `import { expect, test } from "bun:test";`,
    `import { startSimProject } from "@0xp/panio/hal-sim";`,
    ``,
    `test("pauses and resumes blinking on button press", async () => {`,
    `  const sim = await startSimProject({ projectRoot: import.meta.dir + "/..", clock: "stepped", watch: false });`,
    `  try {`,
    ...(externalPullUp ? pullUpSteps(pin) : []),
    `    await sim.send({ type: "pulsePin", pin: "${pin}", high: false, durationMs: 50 });`,
    `    await sim.send({ type: "step", ms: 100 });`,
    `    expect((await sim.snapshot()).logs.map((entry) => entry.message)).toContain("paused");`,
    ``,
    `    await sim.send({ type: "pulsePin", pin: "${pin}", high: false, durationMs: 50 });`,
    `    await sim.send({ type: "step", ms: 100 });`,
    `    expect((await sim.snapshot()).logs.map((entry) => entry.message)).toContain("blinking");`,
    `  } finally {`,
    `    await sim.stop();`,
    `  }`,
    `});`,
    ``,
  ].join("\n");
}

function displayTest(label: string, { name }: BoardManifest): string {
  return [
    `import { expect, test } from "bun:test";`,
    `import { startSimProject } from "@0xp/panio/hal-sim";`,
    ``,
    `test("renders Hello world! on the ${label} display", async () => {`,
    `  const sim = await startSimProject({ projectRoot: import.meta.dir + "/..", clock: "stepped", watch: false });`,
    `  try {`,
    `    await sim.send({ type: "step", ms: ${label === "ST7789" ? 350 : 200} });`,
    `    const snap = await sim.snapshot();`,
    `    expect(snap.displays).toHaveLength(1);`,
    `    expect(snap.displays[0]?.displayOn).toBe(true);`,
    `    expect(snap.logs.map((entry) => entry.message)).toContain("Hello from ${name}");`,
    `  } finally {`,
    `    await sim.stop();`,
    `  }`,
    `});`,
    ``,
  ].join("\n");
}

/** A test against the live server at `url`. */
function httpTest(title: string, steps: string): string {
  return `import { expect, test } from "bun:test";
import { type SimRunner, startSimProject } from "@0xp/panio/hal-sim";

async function serverUrl(sim: SimRunner): Promise<string> {
  while (true) {
    const url = (await sim.snapshot()).httpServer?.url;
    if (url) return url;
    await Bun.sleep(5);
  }
}

test("${title}", async () => {
  const sim = await startSimProject({ projectRoot: import.meta.dir + "/..", httpPort: 0, watch: false });
  try {
    const url = await serverUrl(sim);
${steps}
  } finally {
    await sim.stop();
  }
});
`;
}

function apiTest({ prefix }: TemplateLayout["api"]): string {
  return httpTest(
    "greets the client with JSON",
    `    const hello = await fetch(url + "${prefix}/hello");
    expect(hello.status).toBe(200);
    expect(await hello.json()).toEqual({ message: "Hello world!" });`,
  );
}

function webServerTest({ prefix }: TemplateLayout["api"]): string {
  return httpTest(
    "serves the page and toggles the LED",
    `    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<button>");

    const status = await fetch(url + "${prefix}/status");
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ ledOn: false });

    const toggled = await fetch(url + "${prefix}/status", { method: "POST" });
    expect(toggled.status).toBe(200);
    expect(await toggled.json()).toEqual({ ledOn: true });`,
  );
}

type TemplateGenerator<T> = (board: BoardManifest, layout: TemplateLayout) => T;

const GENERATORS: Readonly<Record<TemplateId, TemplateGenerator<string>>> = {
  empty: emptySource,
  blinker: blinkerSource,
  button: buttonSource,
  ssd1306: ssd1306Source,
  st7789: st7789Source,
  api: apiSource,
  "web-server": webServerSource,
};

const TEST_GENERATORS: Readonly<Record<TemplateId, TemplateGenerator<string>>> = {
  empty: emptyTest,
  blinker: blinkerTest,
  button: buttonTest,
  ssd1306: (board) => displayTest("SSD1306", board),
  st7789: (board) => displayTest("ST7789", board),
  api: (_, { api }) => apiTest(api),
  "web-server": (_, { api }) => webServerTest(api),
};

const FILE_GENERATORS: Partial<Record<TemplateId, TemplateGenerator<readonly TemplateFile[]>>> = {
  api: (_, { api }) => [{ path: `${api.path}/hello/route.ts`, content: HELLO_ROUTE }],
  "web-server": webServerFiles,
};

export function templateSource(
  template: TemplateId,
  board: BoardManifest,
  layout = DEFAULT_LAYOUT,
): string {
  return GENERATORS[template](board, layout);
}

export function templateTestSource(
  template: TemplateId,
  board: BoardManifest,
  layout = DEFAULT_LAYOUT,
): string {
  return TEST_GENERATORS[template](board, layout);
}

/** What a template needs besides its entry and its test. */
export function templateFiles(
  template: TemplateId,
  board: BoardManifest,
  layout = DEFAULT_LAYOUT,
): readonly TemplateFile[] {
  return FILE_GENERATORS[template]?.(board, layout) ?? [];
}
