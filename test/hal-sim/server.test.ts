import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type BoardInfo,
  type ServerMessage,
  type SimCommand,
  type SimServer,
  type SimServerOptions,
  type SimSnapshot,
  runSimCli,
  startSimServer,
} from "@0xp/panio/hal-sim";
import { Canvas, rgb565 } from "@0xp/panio/std/gfx";

import { BOARD_IDS } from "#boards";

import { linkPanio } from "../link-panio.ts";

const ROOT = path.join(import.meta.dir, "../..");
const CLI = path.join(ROOT, "packages/hal-sim/src/cli.ts");

const CONFIG = `import { defineConfig } from "@0xp/panio";

export default defineConfig({ board: "pico" });
`;

const APP = `import { board } from "@0xp/panio/board";
import { Program, log, ms } from "@0xp/panio/std/core";
import { BME280 } from "@0xp/panio/std/drivers/bme280";
import { SSD1306 } from "@0xp/panio/std/drivers/ssd1306";
import { ST7789 } from "@0xp/panio/std/drivers/st7789";
import { rgb565 } from "@0xp/panio/std/gfx";
import { Button } from "@0xp/panio/std/input";
import { Led } from "@0xp/panio/std/led";

const i2c = { sda: board.pins.GP4, scl: board.pins.GP5 };
const program = new Program(board, {
  state: { ledOn: false, blinking: true },
  devices: {
    oled: new SSD1306(board.i2c0, { ...i2c, width: 128, height: 32 }),
    env: new BME280(board.i2c0, i2c),
    tft: new ST7789(board.spi0, {
      sck: board.pins.GP18,
      mosi: board.pins.GP19,
      cs: board.pins.GP17,
      dc: board.pins.GP20,
      rst: board.pins.GP21,
      bl: board.pins.GP22,
      width: 32,
      height: 16,
    }),
    btn: new Button(board.pins.GP15, { pull: "up", debounceMs: 25 }),
    led: new Led(board.pins.LED),
  },
});
const { oled, env, tft, btn, led } = program.devices;

program.on(btn.press, () => {
  program.state.blinking = !program.state.blinking;
  log("toggled");
});
program.every(ms(100), async () => {
  if (program.state.blinking) program.state.ledOn = !program.state.ledOn;
  const reading = await env.read();
  if (reading.ok) {
    const { temperatureC, pressurePa, humidityPct } = reading.value;
    log(\`env \${temperatureC.toFixed(1)} \${(pressurePa / 100).toFixed(0)} \${humidityPct.toFixed(0)}\`);
  }
});
program.watch("ledOn", (ledOn) => led.set(ledOn));
program.spawn(async () => {
  await oled.init();
  oled.canvas.text(8, 12, "Hello world!");
  await oled.flush();
  await env.init();
  await tft.init();
  tft.canvas.fillRect(2, 1, 3, 2, rgb565(255, 128, 0));
  await tft.flush();
});
program.spawn(async () => {
  const into = new Uint8Array(16);
  while (true) {
    const received = await board.hal.uart.read(board.uart0, into);
    if (received.ok) log("rx " + new TextDecoder().decode(into.subarray(0, received.value)));
  }
});
`;

const RADIO_APP = `import { board } from "@0xp/panio/board";
import { Ble } from "@0xp/panio/std/ble";
import { Program, log, ms, sleep } from "@0xp/panio/std/core";
import { Led } from "@0xp/panio/std/led";
import { Wifi } from "@0xp/panio/std/wifi";

const program = new Program(board, {
  state: { ledOn: false },
  devices: {
    wifi: new Wifi(board.wifi),
    ble: new Ble(board.ble, {
      name: "lamp",
      service: "181a",
      characteristics: {
        on: { uuid: "ff01", type: "bool", write: true },
        reply: { uuid: "ff02", type: "text", notify: true },
      },
    }),
    led: new Led(board.pins.LED),
  },
});
const { wifi, ble, led } = program.devices;

program.on(wifi.disconnected, () => log("offline"));
program.on(ble.chars.on.write, (on) => {
  program.state.ledOn = on;
});
program.watch("ledOn", (ledOn) => led.set(ledOn));
program.spawn(async () => {
  await ble.startAdvertising();
  await wifi.connect("home", "secret");
  while (wifi.isConnected()) {
    const response = await wifi.httpGet("http://api.local/lamp");
    const reply = response.ok ? response.value.status + " " + response.value.body : response.error;
    log("got " + reply);
    ble.chars.reply.set(reply);
    await sleep(ms(20));
  }
});
`;

/** An app that says which version of it runs. */
function versionApp(version: string): string {
  return `import { board } from "@0xp/panio/board";
import { Program, log, ms } from "@0xp/panio/std/core";
const program = new Program(board);
program.every(ms(5), () => log("${version}"));
`;
}

type MessageOf<Type extends ServerMessage["type"]> = Extract<ServerMessage, { type: Type }>;

let workDir: string;
const cleanups: (() => Promise<void> | void)[] = [];

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-sim-")));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

/** Like after `panio init`, with or without installed packages. */
async function createProject(app: string, isInstalled = false): Promise<string> {
  const root = await mkdtemp(path.join(workDir, "project-"));
  await mkdir(path.join(root, "src"));
  await Bun.write(path.join(root, "panio.config.ts"), CONFIG);
  await Bun.write(
    path.join(root, "tsconfig.json"),
    `{ "extends": "@0xp/panio/tsconfig.base.json" }`,
  );
  await Bun.write(path.join(root, "src/main.ts"), app);
  if (isInstalled) {
    await linkPanio(root);
  }
  return root;
}

async function serve(projectRoot: string, options: SimServerOptions = {}): Promise<SimServer> {
  const server = await startSimServer({ projectRoot, port: 0, ...options });
  cleanups.push(server.stop);
  return server;
}

/** Resolves once the workbench is up and the app has logged something. */
async function spawnCli(cwd: string) {
  const cli = Bun.spawn([process.execPath, CLI, ".", "--port", "0"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(() => cli.kill());
  let output = "";
  /* Read to the end: the CLI fails like any other program when its output is closed. */
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of cli.stdout) {
      output += decoder.decode(chunk);
    }
  })();
  while (!/^Workbench: /mu.test(output) || !/^\[/mu.test(output)) {
    await Bun.sleep(2);
  }
  const [url = ""] = /http:\S+/u.exec(output) ?? [];
  return { cli, url };
}

async function connect({ url }: Pick<SimServer, "url">) {
  const socket = new WebSocket(`${url.replace("http", "ws")}/ws`);
  const messages: ServerMessage[] = [];
  let sentAt = 0;
  socket.addEventListener("message", ({ data }) => messages.push(JSON.parse(String(data))));
  const closed = new Promise<void>((resolve) => {
    socket.addEventListener("close", () => resolve());
  });
  await new Promise<void>((resolve) => {
    socket.addEventListener("open", () => resolve());
  });
  cleanups.push(() => socket.close());
  return {
    messages,
    closed,
    sendText: (text: string) => {
      sentAt = messages.length;
      socket.send(text);
    },
    send: (command: SimCommand) => {
      sentAt = messages.length;
      socket.send(JSON.stringify(command));
    },
    /** First match since the last command. Bounded by the timeout of the test. */
    until: async <Type extends ServerMessage["type"]>(
      type: Type,
      isWanted: (message: MessageOf<Type>) => boolean = () => true,
    ): Promise<MessageOf<Type>> => {
      const matches = (message: ServerMessage): message is MessageOf<Type> =>
        message.type === type && isWanted(message as MessageOf<Type>);
      while (true) {
        const found = messages.slice(sentAt).find(matches);
        if (found !== undefined) return found;
        await Bun.sleep(2);
      }
    },
  };
}

type Client = Awaited<ReturnType<typeof connect>>;

async function pause(client: Client): Promise<number> {
  client.send({ type: "pause" });
  return (await client.until("clock_state", ({ paused }) => paused)).timestampMs;
}

async function step(client: Client, ms: number): Promise<number> {
  client.send({ type: "step", ms });
  return (await client.until("clock_state")).timestampMs;
}

function ledChanges(client: Client, sinceMs: number): MessageOf<"pin_change">[] {
  return client.messages.filter(
    (message): message is MessageOf<"pin_change"> =>
      message.type === "pin_change" && message.pinName === "GP25" && message.timestampMs > sinceMs,
  );
}

function helloPixels(): number[] {
  const canvas = new Canvas(128, 32, "mono1");
  canvas.text(8, 12, "Hello world!");
  return [...canvas.raw()];
}

describe.each([
  { name: "with installed packages", isInstalled: true },
  { name: "without node_modules", isInstalled: false },
])("an unmodified project $name", ({ isInstalled }) => {
  test("is served with its boards, live state and auto-attached devices", async () => {
    const server = await serve(await createProject(APP, isInstalled));
    const client = await connect(server);

    const snapshotted = await client.until("snapshot");
    expect(client.messages[0]?.type).toBe("boards");
    expect(snapshotted.snapshot.board.id).toBe("pico");
    expect(snapshotted.snapshot.displays[0]).toMatchObject({
      deviceId: "i2c0:0x3c",
      kind: "ssd1306",
      width: 128,
      height: 32,
      displayOn: true,
      pixels: helloPixels(),
    });

    const page = await fetch(server.url);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await page.text()).toContain("<title>panio workbench</title>");

    const boards = (await (await fetch(`${server.url}/api/boards`)).json()) as BoardInfo[];
    expect(boards.map(({ id }) => id).toSorted()).toEqual([...BOARD_IDS].toSorted());
    expect(boards.find(({ id }) => id === "picow")).toEqual({
      id: "picow",
      name: "Raspberry Pi Pico W",
      mcu: "rp2040",
      hal: "rp2",
      cores: 2,
      sramBytes: 264 * 1024,
      flashBytes: 2 * 1024 * 1024,
      wireless: ["wifi", "ble"],
      ledPinId: 64,
      adcPinIds: [26, 27, 28],
      pinAliases: { LED: 64 },
    });

    const tft = await client.until("display_frame", ({ format, displayOn, pixels }) => {
      return format === "rgb565" && displayOn && pixels.some((byte) => byte !== 0);
    });
    const orange = rgb565(255, 128, 0);
    const pixels = new Array<number>(32 * 16 * 2).fill(0);
    for (const index of [34, 35, 36, 66, 67, 68]) {
      pixels.splice(index * 2, 2, orange >> 8, orange & 0xff);
    }
    expect(tft).toMatchObject({ deviceId: "spi0:cs17", width: 32, height: 16, pixels });

    const response = await fetch(`${server.url}/api/snapshot`);
    const { displays, nowMs } = (await response.json()) as SimSnapshot;
    expect(displays.map(({ kind }) => kind)).toEqual(["ssd1306", "st7789"]);
    expect(nowMs).toBeGreaterThanOrEqual(tft.timestampMs);
  });
});

describe("commands", () => {
  test("setBme280 reaches the app and every client, and keeps the values left out", async () => {
    const server = await serve(await createProject(APP));
    const [client, observer] = [await connect(server), await connect(server)];
    await client.until("uart_log", ({ message }) => message === "env 25.0 1013 50");

    client.send({ type: "setBme280", reading: { temperatureC: -12.5, pressurePa: 95_000 } });
    const reading = { temperatureC: -12.5, pressurePa: 95_000, humidityPct: 50 };
    expect(await observer.until("sensor_change", (event) => event.temperatureC < 0)).toMatchObject({
      deviceId: "i2c0:0x76",
      kind: "bme280",
      ...reading,
    });
    await client.until("uart_log", ({ message }) => message === "env -12.5 950 50");

    client.send({ type: "setBme280", deviceId: "i2c0:0x76", reading: { humidityPct: 80 } });
    await client.until("uart_log", ({ message }) => message === "env -12.5 950 80");
    expect((await server.runner.snapshot()).sensors).toMatchObject([
      { ...reading, humidityPct: 80 },
    ]);
    client.send({ type: "setBme280", deviceId: "i2c0:0x77", reading: {} });
    expect(await client.until("app_error")).toMatchObject({ source: "command" });
  });

  test("pulsePin presses the button, which stops and restarts the blinking", async () => {
    const client = await connect(await serve(await createProject(APP)));
    await client.until("pin_change", ({ pinName, level }) => pinName === "GP25" && level);
    const pausedAt = await pause(client);

    client.send({ type: "pulsePin", pin: "GP15", high: false, durationMs: 40 });
    await client.until("uart_log", ({ message }) => message === "toggled");
    await step(client, 1000);
    expect(ledChanges(client, pausedAt)).toEqual([]);

    client.send({ type: "pulsePin", pin: "GP15", high: false, durationMs: 40 });
    await client.until("uart_log", ({ message }) => message === "toggled");
    await step(client, 1000);
    expect(ledChanges(client, pausedAt)).toHaveLength(10);
  });

  test("pause, step, resume and setSpeed control the clock", async () => {
    const server = await serve(await createProject(APP));
    const client = await connect(server);
    const pausedAt = await pause(client);
    await Bun.sleep(30);
    expect((await server.runner.snapshot()).nowMs).toBe(pausedAt);
    expect(await step(client, 250)).toBe(pausedAt + 250);
    expect((await server.runner.snapshot()).nowMs).toBe(pausedAt + 250);

    client.send({ type: "setSpeed", speed: 50 });
    await client.until("clock_state", ({ speed }) => speed === 50);
    client.send({ type: "resume" });
    expect(await client.until("clock_state")).toMatchObject({ paused: false, speed: 50 });
    await client.until("uart_log", ({ timestampMs }) => timestampMs > pausedAt + 1250);
  });

  test("reach pins, the ADC and the UART", async () => {
    const client = await connect(await serve(await createProject(APP)));
    client.send({ type: "setPin", pin: "GP15", high: false });
    expect(await client.until("pin_change", ({ pinId }) => pinId === 15)).toMatchObject({
      level: false,
    });
    client.send({ type: "releasePin", pin: "GP15" });
    expect(await client.until("pin_change", ({ pinId }) => pinId === 15)).toMatchObject({
      level: true,
    });
    client.send({ type: "setAdc", pin: "GP26", value: 1234 });
    expect(await client.until("adc_change")).toMatchObject({ pinId: 26, value: 1234 });
    client.send({ type: "injectUartRx", text: "höh" });
    await client.until("uart_log", ({ message }) => message === "rx höh");
    client.send({ type: "injectUartRx", busId: 0, bytes: [111, 107] });
    await client.until("uart_log", ({ message }) => message === "rx ok");
  });

  test("that make no sense are answered with an error", async () => {
    const server = await serve(await createProject(APP));
    const client = await connect(server);
    for (const [text, problem] of [
      ["{", "JSON"],
      [`{"type":"explode"}`, "expected a command"],
      [`{"type":"setPin","pin":"GP15"}`, `"high" must be true or false`],
      [`{"type":"switchBoard","boardId":"uno"}`, "no board"],
      [`{"type":"setPin","pin":"GP99","high":true}`, "pico has no pin GP99"],
      [`{"type":"step","ms":-1}`, "cannot advance"],
      [`{"type":"wifiDrop"}`, "pico has no Wi-Fi"],
      [`{"type":"wifiMockHttp","method":"PUT"}`, `"method" must be "GET" or "POST"`],
      [`{"type":"bleWrite","charId":0,"value":null}`, `"value" must be a boolean`],
    ] as const) {
      client.sendText(text);
      const { source, message } = await client.until("app_error");
      expect(source).toBe("command");
      expect(message).toContain(problem);
    }
    expect(server.runner.appError).toBeUndefined();
    const foreign = await fetch(`${server.url}/ws`, { headers: { origin: "http://evil.test" } });
    expect(foreign.status).toBe(403);
  });
});

describe("an unmodified Wi-Fi and BLE app", () => {
  test("is driven through the workbench", async () => {
    const server = await serve(await createProject(RADIO_APP), { board: "esp32-s3" });
    const client = await connect(server);
    const { snapshot } = await client.until("snapshot");
    expect(snapshot).toMatchObject({
      wifi: { connected: true, ssid: "home", ip: "192.168.4.2", rssi: -48 },
      ble: { name: "lamp", advertising: true, connected: false },
    });
    await client.until("uart_log", ({ message }) => message === "got dns_failed");

    client.send({ type: "wifiSetRssi", rssi: -71 });
    await client.until("wifi_state", ({ rssi }) => rssi === -71);
    const url = "http://api.local/";
    client.send({ type: "wifiMockHttp", method: "GET", url, status: 200, body: "päällä" });
    expect(await client.until("wifi_http", ({ result }) => result.ok)).toMatchObject({
      request: { method: "GET", url: `${url}lamp` },
      result: { value: { status: 200, body: "päällä", length: 9 } },
    });

    client.send({ type: "bleConnect" });
    await client.until("ble_state", ({ connected, advertising }) => connected && !advertising);
    await client.until("ble_char", ({ notified, value }) => notified && value === "200 päällä");
    client.send({ type: "bleWrite", charId: 0, value: true });
    await client.until("ble_char", ({ charId, value }) => charId === 0 && value === true);
    await client.until("neopixel_frame", ({ pixels }) => pixels.some((channel) => channel > 0));
    client.send({ type: "bleWrite", charId: 1, value: "no" });
    expect((await client.until("app_error")).message).toContain("ff02 is not writable");
    client.send({ type: "bleDisconnect" });
    await client.until("ble_state", ({ connected, advertising }) => !connected && advertising);

    client.send({ type: "wifiDrop" });
    await client.until("wifi_state", ({ connected }) => !connected);
    await client.until("uart_log", ({ message }) => message === "offline");

    client.send({ type: "reload" });
    await client.until("reloaded");
    const reloaded = await client.until("snapshot");
    expect(reloaded.snapshot.wifi?.exchanges[0]?.result).toMatchObject({ ok: true });
  });
});

describe("reloads", () => {
  test("switchBoard restarts the app, also on a board that lacks its pins", async () => {
    const server = await serve(await createProject(APP));
    const client = await connect(server);
    await client.until("snapshot");

    client.send({ type: "switchBoard", boardId: "pico2w" });
    expect(await client.until("reloaded")).toEqual({ type: "reloaded", boardId: "pico2w" });
    const { snapshot } = await client.until("snapshot");
    expect(snapshot.board.id).toBe("pico2w");
    expect(snapshot.displays[0]?.pixels).toEqual(helloPixels());
    await client.until("uart_log", ({ message }) => message.startsWith("env"));
    expect(client.messages.map(({ type }) => type)).not.toContain("app_error");

    client.send({ type: "switchBoard", boardId: "esp32-c3" });
    await client.until("reloaded", ({ boardId }) => boardId === "esp32-c3");
    const { source, message } = await client.until("app_error");
    expect(source).toBe("app");
    expect(message).toContain("esp32-c3 has no pin GP4");
    expect((await fetch(`${server.url}/api/snapshot`)).status).toBe(200);

    client.send({ type: "switchBoard", boardId: "pico" });
    await client.until("uart_log", ({ message: line }) => line.startsWith("env"));
    expect(server.runner.appError).toBeUndefined();
  });

  test("follow edits of the sources and the config, and survive broken ones", async () => {
    const root = await createProject(versionApp("one"));
    const main = path.join(root, "src/main.ts");
    const server = await serve(root);
    const client = await connect(server);
    await client.until("uart_log", ({ message }) => message === "one");

    await Bun.write(main, versionApp("two"));
    await client.until("uart_log", ({ message }) => message === "two");
    expect(await client.until("reloaded")).toMatchObject({ boardId: "pico" });

    await Bun.write(main, "const = 1;");
    expect((await client.until("app_error")).message).toContain("src/main.ts:1:");
    const latecomer = await connect(server);
    await latecomer.until("app_error", ({ source }) => source === "app");

    await Bun.write(main, "while (true) {}");
    await Bun.sleep(400);
    await Bun.write(main, versionApp("three"));
    await client.until("uart_log", ({ message }) => message === "three");
    expect(server.runner.appError).toBeUndefined();

    const config = path.join(root, "panio.config.ts");
    await Bun.write(config, CONFIG.replace("pico", "nano"));
    await client.until("app_error", ({ message }) => message.includes(`"board" is "nano"`));
    expect((await server.runner.snapshot()).board.id).toBe("pico");
    await Bun.write(config, CONFIG.replace("pico", "picow"));
    await client.until("reloaded", ({ boardId }) => boardId === "picow");
  });

  test("tell every client about pages that cannot be bundled, next to an error of the app", async () => {
    const root = await createProject(`${versionApp("alive")}throw new Error("app");`);
    await Bun.write(path.join(root, "src/web/index.html"), `<script src="./gone.ts"></script>`);
    const server = await serve(root, { board: "picow" });
    expect(server.runner.errors).toMatchObject([{ message: expect.stringContaining("app") }]);
    await Bun.write(path.join(root, "src/main.ts"), versionApp("fixed"));
    const client = await connect(server);
    const { message } = await client.until("app_error", ({ source }) => source === "web");
    expect(message).toStartWith(path.join(root, "src/web/index.html:1:"));
    const latecomer = await connect(server);
    await latecomer.until("app_error", ({ source }) => source === "web");
    await rm(path.join(root, "src/web/index.html"));
    await client.until("assets_changed", ({ paths }) => paths.includes("/"));
    expect(server.runner.errors).toEqual([]);
  });

  test("bring back an app that has exited", async () => {
    const root = await createProject("setTimeout(() => process.exit(3), 20);");
    const server = await serve(root, { watch: false });
    const client = await connect(server);
    const { message } = await client.until("app_error");
    expect(message).toBe("the app exited with code 3");
    expect((await fetch(`${server.url}/api/snapshot`)).status).toBe(503);
    await Bun.write(path.join(root, "src/main.ts"), versionApp("back"));
    client.send({ type: "reload" });
    await client.until("uart_log", (line) => line.message === "back");
  });
});

describe("options", () => {
  test("replace the config and turn auto-attached devices off", async () => {
    const root = await createProject("");
    await rm(path.join(root, "panio.config.ts"));
    await Bun.write(path.join(root, "demo/app.ts"), APP);
    const server = await serve(root, { board: "pico2", entry: "demo/app.ts", autoDevices: false });
    const { board, displays, pins } = await server.runner.snapshot();
    expect(board.id).toBe("pico2");
    expect(displays).toEqual([]);
    expect(pins.find(({ id }) => id === 25)?.mode).toBe("output");
  });
});

describe("shutdown", () => {
  test("closes sockets, the port and the worker", async () => {
    const server = await startSimServer({ projectRoot: await createProject(APP), port: 0 });
    const client = await connect(server);
    const pending = server.runner.reload();
    await server.stop();
    await client.closed;
    await pending;
    expect(server.runner.snapshot()).rejects.toThrow("not running");
    expect(fetch(server.url)).rejects.toThrow();
  });

  test.each(["SIGINT", "SIGTERM"] as const)("%s ends the CLI", async (signal) => {
    const { cli, url } = await spawnCli(await createProject(versionApp("tick")));
    await connect({ url });
    cli.kill(signal);
    expect(await cli.stderr.text()).toBe("");
    expect(await cli.exited).toBe(0);
  });
});

/** Under `bun test` a worker exits on uncaught errors whatever it listens to; under `bun` not. */
describe("an app that throws at run time", () => {
  test("goes on and reports every error", async () => {
    const app = `${versionApp("alive")}
program.every(ms(20), () => {
  throw new Error("rejected");
});
setTimeout(() => {
  throw new Error("thrown");
}, 50);
`;
    const { cli, url } = await spawnCli(await createProject(app));
    const client = await connect({ url });
    const { message } = await client.until("app_error", (error) =>
      error.message.includes("error: thrown"),
    );
    expect(message).toContain("src/main.ts:10:");
    await pause(client);
    await step(client, 5);
    await client.until("uart_log", (line) => line.message === "alive");
    cli.kill();
    expect(await cli.stderr.text()).toContain("error: rejected");
    expect(await cli.exited).toBe(0);
  });
});

describe("runSimCli", () => {
  async function run(argv: readonly string[], signal?: AbortSignal) {
    const output = { stdout: "", stderr: "" };
    const code = await runSimCli(argv, {
      cwd: workDir,
      stdout: (text) => void (output.stdout += text),
      stderr: (text) => void (output.stderr += text),
      ...(signal !== undefined && { signal }),
    });
    return { code, ...output };
  }

  test("explains itself and rejects wrong usage", async () => {
    const help = await run(["--help"]);
    expect(help).toMatchObject({ code: 0, stderr: "" });
    expect(help.stdout).toContain("--no-auto-devices");
    for (const [argv, problem] of [
      [["--board", "uno"], `unknown board "uno"`],
      [["--port", "70000"], "expected 0 to 65535"],
      [["--fast"], "--fast"],
      [["a", "b"], `unexpected argument "b"`],
    ] as const) {
      const { code, stderr } = await run(argv);
      expect(code).toBe(2);
      expect(stderr).toContain(problem);
    }
    for (const [argv, problem] of [
      [["."], "no panio.config.ts or panio.config.json in"],
      [["nowhere", "--board", "pico"], "nowhere does not exist"],
    ] as const) {
      const { code, stderr } = await run(argv);
      expect(code).toBe(1);
      expect(stderr).toContain(problem);
    }
  });

  test("prints the serial log without a server", async () => {
    const root = await createProject(versionApp("tick"));
    const { code, stdout } = await run([root, "--headless"], AbortSignal.timeout(300));
    expect(code).toBe(0);
    expect(stdout).toContain("Simulating");
    expect(stdout).toContain("[0.005] tick\n");
    expect(stdout).not.toContain("http");
  });
});
