import path from "node:path";

import { type BoardManifest, getPinById } from "#boards";

import { DEFAULT_ENTRY } from "./config.ts";
import type { ResolvedApiConfig, ResolvedPanioConfig } from "./define-config.ts";

export const TEMPLATE_IDS = [
  "empty",
  "blinker",
  "button",
  "ssd1306",
  "st7789",
  "api",
  "web-server",
  "web-ui",
] as const;

export type TemplateId = (typeof TEMPLATE_IDS)[number];

export interface TemplateLayout extends Pick<ResolvedPanioConfig, "entry" | "web"> {
  readonly api: Pick<ResolvedApiConfig, "path" | "prefix">;
}

export const DEFAULT_LAYOUT: TemplateLayout = {
  entry: DEFAULT_ENTRY,
  web: "src/web",
  api: { path: "src/api", prefix: "/api" },
};

/** Version ranges by package name, like in `package.json`. */
export type Dependencies = Readonly<Record<string, string>>;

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
  { id: "web-ui", label: "web ui with preact" },
];

export const DEFAULT_TEMPLATE: TemplateId = "blinker";

const WIFI_TEMPLATES: ReadonlySet<TemplateId> = new Set(["api", "web-server", "web-ui"]);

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

function webUiSource(board: BoardManifest): string {
  return `import { board } from "@0xp/panio/board";
import { Program, log, ms } from "@0xp/panio/std/core";
import { HttpServer } from "@0xp/panio/std/http";
import { Led } from "@0xp/panio/std/led";
import { Wifi } from "@0xp/panio/std/wifi";

export const program = new Program(board, {
  state: { ledOn: false, blinking: true },
  devices: {
    led: new Led(board.pins.LED),
    wifi: new Wifi(board.wifi),
    // Every open page keeps a connection
    server: new HttpServer(board.wifi, { maxConnections: 8 }),
  },
});

program.every(ms(500), () => {
  if (program.state.blinking) program.state.ledOn = !program.state.ledOn;
});

program.watch("ledOn", (ledOn) => {
  if (ledOn) program.devices.led.on();
  else program.devices.led.off();
});

${serveTask(board, "")}`;
}

/** How `file` imports `target`; both are relative to the project. */
function specifier(file: string, target: string): string {
  const relative = path.posix.relative(path.posix.dirname(file), target);
  return JSON.stringify(relative.startsWith(".") ? relative : `./${relative}`);
}

function statusRoute(routePath: string, entry: string): string {
  return `import { Response } from "@0xp/panio/std/http";

import { program } from ${specifier(routePath, entry)};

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
  { entry, web, api }: TemplateLayout,
): readonly TemplateFile[] {
  const routePath = `${api.path}/status/route.ts`;
  return [
    { path: routePath, content: statusRoute(routePath, entry) },
    { path: `${web}/index.html`, content: webServerPage(board, api.prefix) },
  ];
}

const SHARED_TYPES = "src/shared/types.ts";

function sharedTypes(prefix: string): string {
  return `/** What \`GET ${prefix}/led\` sends whenever it changes. */
export interface LedState {
  readonly on: boolean;
  readonly blinking: boolean;
}

/** What \`PUT ${prefix}/led\` takes. */
export type BlinkRequest = Pick<LedState, "blinking">;
`;
}

function ledRoute(routePath: string, entry: string): string {
  return `import { sec } from "@0xp/panio/std/core";
import { type Request, Response } from "@0xp/panio/std/http";

import { program } from ${specifier(routePath, entry)};
import type { BlinkRequest } from ${specifier(routePath, SHARED_TYPES)};

export function GET() {
  return Response.sse(async (events) => {
    while (true) {
      const { ledOn, blinking } = program.state;
      const sent = await events.send({ data: \`{"on":\${ledOn},"blinking":\${blinking}}\` });
      if (!sent.ok) return;
      // The timeout finds out about closed pages while nothing changes
      await program.until(
        () => program.state.ledOn !== ledOn || program.state.blinking !== blinking,
        { timeout: sec(10) },
      );
    }
  });
}

export function PUT(req: Request) {
  const wanted = req.json<BlinkRequest>();
  if (!wanted.ok) return Response.text(wanted.error, { status: 400 });
  program.state.blinking = wanted.value.blinking;
  return new Response("", { status: 204 });
}
`;
}

function uiPage({ name }: BoardManifest): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width" />
    <title>${name}</title>
    <link rel="stylesheet" href="./style.css" />
    <script type="module" src="./main.tsx"></script>
  </head>
  <body></body>
</html>
`;
}

function uiClient({ web, api }: TemplateLayout): string {
  return `import { render } from "preact";
import { useEffect, useState } from "preact/hooks";

import type { BlinkRequest, LedState } from ${specifier(`${web}/main.tsx`, SHARED_TYPES)};

async function setBlinking(wanted: BlinkRequest) {
  await fetch("${api.prefix}/led", { method: "PUT", body: JSON.stringify(wanted) });
}

/** Follows the LED. Undefined while there is no connection. */
function useLed(): LedState | undefined {
  const [led, setLed] = useState<LedState>();
  useEffect(() => {
    const events = new EventSource("${api.prefix}/led");
    events.onmessage = ({ data }) => setLed(JSON.parse(data));
    events.onerror = () => setLed(undefined);
    return () => events.close();
  }, []);
  return led;
}
`;
}

function uiApp({ name }: BoardManifest): string {
  return `
function Blinker({ on, blinking }: LedState) {
  return (
    <>
      <p class={on ? "led on" : "led"}>LED {on ? "on" : "off"}</p>
      <button
        role="switch"
        aria-checked={blinking}
        onClick={() => setBlinking({ blinking: !blinking })}
      >
        Blink
      </button>
    </>
  );
}

function App() {
  const led = useLed();
  return (
    <main>
      <h1>${name}</h1>
      {led ? <Blinker {...led} /> : <p role="alert">Not connected</p>}
    </main>
  );
}

render(<App />, document.body);
`;
}

const UI_STYLE = `:root {
  color-scheme: light dark;
  font: 1.25rem system-ui;
}

main {
  display: grid;
  gap: 1.5rem;
  max-width: 24rem;
  margin: 10vh auto;
  padding: 0 1rem;
}

button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 1rem;
  border: 1px solid gray;
  border-radius: 1rem;
  background: none;
  color: inherit;
  font: inherit;
}

button::after {
  width: 3.5rem;
  height: 2rem;
  border-radius: 1rem;
  background: radial-gradient(circle at 1rem, white 0.7rem, transparent 0.75rem) gray;
  content: "";
}

button[aria-checked="true"]::after {
  background: radial-gradient(circle at 2.5rem, white 0.7rem, transparent 0.75rem) green;
}

.led::before {
  display: inline-block;
  width: 1rem;
  height: 1rem;
  margin-right: 0.75rem;
  border-radius: 50%;
  background: gray;
  content: "";
}

.led.on::before {
  background: limegreen;
  box-shadow: 0 0 1rem limegreen;
}

[role="alert"] {
  color: light-dark(firebrick, salmon);
}
`;

const UI_TSCONFIG = `{
  "extends": "@0xp/panio/tsconfig.web.json",
  "compilerOptions": {
    "jsxImportSource": "preact"
  }
}
`;

function webUiFiles(board: BoardManifest, layout: TemplateLayout): readonly TemplateFile[] {
  const { entry, web, api } = layout;
  const routePath = `${api.path}/led/route.ts`;
  return [
    { path: routePath, content: ledRoute(routePath, entry) },
    { path: SHARED_TYPES, content: sharedTypes(api.prefix) },
    { path: `${web}/index.html`, content: uiPage(board) },
    { path: `${web}/main.tsx`, content: uiClient(layout) + uiApp(board) },
    { path: `${web}/style.css`, content: UI_STYLE },
    { path: `${web}/tsconfig.json`, content: UI_TSCONFIG },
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

function webUiTest({ prefix }: TemplateLayout["api"]): string {
  return httpTest(
    "serves the page and follows the LED",
    `    expect(await (await fetch(url)).text()).toContain("/index.js");
    expect((await fetch(url + "/index.js")).status).toBe(200);

    const led = url + "${prefix}/led";
    const events = (await fetch(led)).body!.pipeThrough(new TextDecoderStream()).getReader();
    const first = await events.read();
    expect(first.value).toContain('"blinking":true');
    expect((await events.read()).value).not.toBe(first.value);

    const stopped = await fetch(led, { method: "PUT", body: JSON.stringify({ blinking: false }) });
    expect(stopped.status).toBe(204);
    while (!(await events.read()).value?.includes('"blinking":false'));

    expect((await fetch(led, { method: "PUT", body: "off" })).status).toBe(400);`,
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
  "web-ui": webUiSource,
};

const TEST_GENERATORS: Readonly<Record<TemplateId, TemplateGenerator<string>>> = {
  empty: emptyTest,
  blinker: blinkerTest,
  button: buttonTest,
  ssd1306: (board) => displayTest("SSD1306", board),
  st7789: (board) => displayTest("ST7789", board),
  api: (_, { api }) => apiTest(api),
  "web-server": (_, { api }) => webServerTest(api),
  "web-ui": (_, { api }) => webUiTest(api),
};

const FILE_GENERATORS: Partial<Record<TemplateId, TemplateGenerator<readonly TemplateFile[]>>> = {
  api: (_, { api }) => [{ path: `${api.path}/hello/route.ts`, content: HELLO_ROUTE }],
  "web-server": webServerFiles,
  "web-ui": webUiFiles,
};

const DEPENDENCIES: Partial<Record<TemplateId, Dependencies>> = {
  "web-ui": { preact: "^11.3.0" },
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

/** What a template needs besides `@0xp/panio`. */
export function templateDependencies(template: TemplateId): Dependencies {
  return DEPENDENCIES[template] ?? {};
}
