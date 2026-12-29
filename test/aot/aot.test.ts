import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, cp, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { doctor } from "@0xp/panio";
import type { BoardInfo, ServerMessage, SimSnapshot } from "@0xp/panio/hal-sim";

import { BOARD_IDS } from "#boards";

import pkg from "../../package.json" with { type: "json" };
import { linkPanio } from "../link-panio.ts";
import { RADIO_APP } from "../radio-app.ts";

const ROOT = path.join(import.meta.dir, "../..");
const BUILT_FLASHER = path.join(ROOT, "native/flasher/target/release/panio-flasher");

function configFor(board: string): string {
  return `import { defineConfig } from "@0xp/panio";

export default defineConfig({ board: "${board}" });
`;
}

const SIM_APP = `import { board } from "@0xp/panio/board";
import { Program, log, ms } from "@0xp/panio/std/core";
import { SSD1306 } from "@0xp/panio/std/drivers/ssd1306";
import { Led } from "@0xp/panio/std/led";

const { GP4: sda, GP5: scl, LED } = board.pins;
const program = new Program(board, {
  devices: {
    oled: new SSD1306(board.i2c0, { sda, scl, width: 128, height: 32 }),
    led: new Led(LED),
  },
});
const { oled, led } = program.devices;
program.spawn(async () => {
  await oled.init();
});
program.every(ms(20), async () => {
  led.toggle();
  oled.canvas.fillRect(0, 0, 8, 8);
  await oled.flush();
  log("tick");
});
`;

const SERVER_APP = `import { board } from "@0xp/panio/board";
import { Program } from "@0xp/panio/std/core";
import { HttpServer } from "@0xp/panio/std/http";
import { Wifi } from "@0xp/panio/std/wifi";

const program = new Program(board, {
  devices: { wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi) },
});
const { wifi, server } = program.devices;
program.spawn(async () => {
  await wifi.startAp("panio-setup", "password");
  await server.start();
});
`;

const { boards } = await doctor({ projectRoot: ROOT, boards: ["arduino-nano", "esp32-c3"] });
const [isNanoReady, isC3Ready] = boards.map(({ ready }) => ready);

let workDir: string;
let project: string;
let cacheDir: string;

/** The binaries run from copies, so that nothing beside `dist/` can help them. */
beforeAll(async () => {
  workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-aot-")));
  project = path.join(workDir, "project");
  cacheDir = path.join(workDir, "cache");
  const build = Bun.spawn([process.execPath, "run", "build:aot"], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "pipe"],
  });
  const log = await build.stderr.text();
  if ((await build.exited) !== 0) throw new Error(log);
  for (const name of ["panio", "panio-sim"]) {
    await cp(path.join(ROOT, "dist", name), path.join(workDir, "bin", name));
  }
  await Bun.write(path.join(workDir, "bin/panio-flasher"), "#!/bin/sh\n");
  await chmod(path.join(workDir, "bin/panio-flasher"), 0o755);
  await linkPanio(project);
  expect(await panio("init", "--board", "arduino-nano", "--dir", project)).toMatchObject({
    code: 0,
  });
}, 120_000);

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

function spawnBinary(name: string, args: readonly string[]) {
  return Bun.spawn([path.join(workDir, "bin", name), ...args], {
    cwd: workDir,
    env: {
      ...process.env,
      PANIO_CACHE_DIR: cacheDir,
      PANIO_FLASHER_BIN: undefined,
      PANIO_TSGO_BIN: undefined,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function run(name: string, ...args: readonly string[]) {
  const startedAt = performance.now();
  const child = spawnBinary(name, args);
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  return { code, stdout, stderr, durationMs: performance.now() - startedAt };
}

async function panio(...args: readonly string[]) {
  return run("panio", ...args);
}

/** Resolves once the workbench is up. */
async function spawnSim(projectRoot: string, ...flags: readonly string[]) {
  const child = spawnBinary("panio-sim", [projectRoot, "--port", "0", ...flags]);
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let output = "";
  let url: string | undefined;
  while (url === undefined) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`${output}${await child.stderr.text()}`);
    output += value;
    url = /^Workbench: (\S+)$/mu.exec(output)?.[1];
  }
  /* Read to the end, so that the log never blocks the simulator. */
  void (async () => {
    while (!(await reader.read()).done);
  })();
  return { child, url };
}

/** `until` resolves with the first message that matches, and is bounded by the test's timeout. */
function listen(url: string) {
  const messages: ServerMessage[] = [];
  const socket = new WebSocket(`${url.replace("http", "ws")}/ws`);
  socket.addEventListener("message", ({ data }) => messages.push(JSON.parse(String(data))));
  return async (isWanted: (message: ServerMessage) => boolean): Promise<ServerMessage> => {
    while (true) {
      const found = messages.find(isWanted);
      if (found !== undefined) return found;
      await Bun.sleep(5);
    }
  };
}

test("prints its version and the boards", async () => {
  expect(await panio("--version")).toMatchObject({
    code: 0,
    stdout: `${pkg.version}\n`,
    stderr: "",
  });
  const list = await panio("boards");
  expect(list).toMatchObject({ code: 0, stderr: "" });
  expect(list.stdout).toContain("arduino-nano");
});

test("doctor reads panio.config.ts and finds the flasher", async () => {
  const { code, stdout, stderr } = await panio("doctor", "--json", "--dir", project);
  const isEmbedded = await Bun.file(BUILT_FLASHER).exists();
  const flasher = path.join(isEmbedded ? cacheDir : workDir, "bin/panio-flasher");
  expect({ code, stderr }).toEqual({ code: isNanoReady ? 0 : 1, stderr: "" });
  expect(JSON.parse(stdout)).toMatchObject({
    type: "doctor_report",
    report: { boards: [{ board: "arduino-nano" }], flasher: { ok: true, value: flasher } },
  });
});

test("check typechecks with the embedded compiler, which concurrent runs extract once", async () => {
  const runs = await Promise.all([
    panio("check", "--dir", project),
    panio("check", "--dir", project),
  ]);
  for (const run of runs) expect(run).toMatchObject({ code: 0, stderr: "" });
  expect(await readdir(path.join(cacheDir, "tsgo"))).toEqual([
    expect.stringContaining(`-${process.platform}-${process.arch}-`),
  ]);

  const main = path.join(project, "src/main.ts");
  const source = await Bun.file(main).text();
  await Bun.write(main, `${source}\nconst broken: number = "text";\n`);
  const { code, stdout, stderr } = await panio("check", "--dir", project);
  await Bun.write(main, source);
  expect(code).toBe(1);
  expect(stdout + stderr).toContain("error [TS2322]");
}, 30_000);

test.skipIf(!isNanoReady)(
  "build links against the embedded runtime and reuses its extracted copy",
  async () => {
    const extracted = path.join(cacheDir, "runtime");
    const cold = await panio("build", "--json", "--dir", project);
    expect(cold).toMatchObject({ code: 0, stderr: "" });
    expect(cold.stdout).toContain('"hal_cache_miss"');
    const hex = Bun.file(path.join(project, "build/arduino-nano/arduino-nano.hex"));
    expect(await hex.text()).toEndWith(":00000001FF\n");
    const [hash = ""] = await readdir(extracted);
    expect(hash).toMatch(/^[0-9a-f]{12}$/);
    const before = await stat(path.join(extracted, hash));

    const warm = await panio("build", "--json", "--dir", project);
    expect(warm).toMatchObject({ code: 0, stderr: "" });
    expect(warm.stdout).toContain('"hal_cache_hit"');
    expect(await readdir(extracted)).toEqual([hash]);
    expect((await stat(path.join(extracted, hash))).ino).toBe(before.ino);
    console.log(`aot cold ${cold.durationMs.toFixed(0)} ms, warm ${warm.durationMs.toFixed(0)} ms`);
  },
  60_000,
);

test.skipIf(!isC3Ready)(
  "build links both radios from the embedded runtime",
  async () => {
    const root = path.join(workDir, "radio");
    await Bun.write(path.join(root, "panio.config.ts"), configFor("esp32-c3"));
    await Bun.write(path.join(root, "src/main.ts"), RADIO_APP);
    await linkPanio(root);
    const { code, stdout, stderr } = await panio("build", "--json", "--dir", root);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const [hash = ""] = await readdir(path.join(cacheDir, "runtime"));
    for (const radio of ["wifi", "ble"]) {
      const source = path.join(cacheDir, "runtime", hash, `hal-esp32/hal_esp32_${radio}.c`);
      expect(stdout).toContain(JSON.stringify({ type: "compile_start", file: source }));
    }
    const image = await Bun.file(path.join(root, "build/esp32-c3/esp32-c3.bin")).bytes();
    expect(image[0x1_0000]).toBe(0xe9);
  },
  120_000,
);

test("a new embedded flasher replaces an extracted one of the same size", async () => {
  const name = process.platform === "win32" ? "panio-flasher.exe" : "panio-flasher";
  const directory = path.join(workDir, "flasher");
  const embedded = path.join(directory, name);
  const extracted = path.join(directory, "cache/bin", name);
  await Bun.write(embedded, "#!/bin/sh\necho new\n");
  await Bun.write(extracted, "#!/bin/sh\necho old\n");
  await chmod(extracted, 0o755);
  const probe = path.join(directory, "probe");
  const entry = path.join(import.meta.dir, "embedded-flasher.ts");
  await Bun.$`${process.execPath} build --compile --aot --trim --asset=${embedded} ${entry} --outfile ${probe}`
    .cwd(ROOT)
    .quiet();

  const env = { PANIO_CACHE_DIR: path.join(directory, "cache") };
  const resolved = await Bun.$`${probe}`.env(env).json();
  expect(resolved).toEqual({ ok: true, value: extracted });
  expect(await Bun.$`${extracted}`.text()).toBe("new\n");
  expect(await readdir(path.dirname(extracted))).toEqual([name]);
}, 30_000);

describe("panio-sim", () => {
  test("prints its usage", async () => {
    const help = await run("panio-sim", "--help");
    expect(help).toMatchObject({ code: 0, stderr: "" });
    expect(help.stdout).toContain("--headless");
  });

  test("serves a project without node_modules until SIGINT", async () => {
    const root = path.join(workDir, "bare");
    const main = path.join(root, "src/main.ts");
    await Bun.write(path.join(root, "panio.config.ts"), configFor("pico"));
    await Bun.write(main, SIM_APP);
    const { child, url } = await spawnSim(root);
    const until = listen(url);

    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>panio workbench</title>");
    const infos = (await (await fetch(`${url}/api/boards`)).json()) as BoardInfo[];
    expect(infos.map(({ id }) => id).toSorted()).toEqual([...BOARD_IDS].toSorted());

    await until((message) => message.type === "uart_log" && message.message === "tick");
    const isLit = (message: ServerMessage) =>
      message.type === "display_frame" && message.pixels.some((byte) => byte !== 0);
    expect(await until(isLit)).toMatchObject({
      deviceId: "i2c0:0x3c",
      width: 128,
      height: 32,
    });
    const snapshot = (await (await fetch(`${url}/api/snapshot`)).json()) as SimSnapshot;
    expect(snapshot).toMatchObject({ board: { id: "pico" }, displays: [{ kind: "ssd1306" }] });
    expect(await readdir(path.join(cacheDir, "sim-pkgs"))).toEqual([
      expect.stringMatching(/^[0-9a-f]{12}$/),
    ]);

    await Bun.write(main, `import "@0xp/panio/std/missing";\n`);
    const failure = await until(({ type }) => type === "app_error");
    expect(failure).toMatchObject({ message: expect.stringContaining("@0xp/panio/std/missing") });
    expect(failure).not.toMatchObject({ message: expect.stringContaining("$bunfs") });

    child.kill("SIGINT");
    expect(await child.exited).toBe(0);
  }, 30_000);

  test("bundles pages with packages of the project, and again after each change", async () => {
    const root = path.join(workDir, "pages");
    await Bun.write(path.join(root, "panio.config.ts"), configFor("picow"));
    await Bun.write(path.join(root, "src/main.ts"), SERVER_APP);
    const tsconfig = { compilerOptions: { jsx: "react-jsx", jsxImportSource: "dom" } };
    await Bun.write(path.join(root, "src/web/tsconfig.json"), JSON.stringify(tsconfig));
    const main = path.join(root, "src/web/main.tsx");
    await Bun.write(main, `console.log(<h1>one</h1>);`);
    await Bun.write(
      path.join(root, "src/web/index.html"),
      `<h1>Home</h1><script type="module" src="./main.tsx"></script>`,
    );
    const { child, url } = await spawnSim(root, "--http-port", "0");
    const until = listen(url);
    expect(await until(({ type }) => type === "app_error")).toMatchObject({
      source: "web",
      message: expect.stringContaining(`${main}:1:`),
    });

    const dom = path.join(root, "node_modules/dom");
    await Bun.write(path.join(dom, "index.js"), `export const jsx = (...node) => ["made", node];`);
    await Bun.write(path.join(dom, "package.json"), `{ "exports": { "./*": "./index.js" } }`);
    await Bun.write(path.join(root, "package.json"), `{ "dependencies": { "dom": "1.0.0" } }`);
    await until(({ type }) => type === "assets_changed");
    const snapshot = (await (await fetch(`${url}/api/snapshot`)).json()) as SimSnapshot;
    const site = snapshot.httpServer?.url;
    const page = await fetch(`${site}/`);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await page.text()).toContain('src="/index.js"');
    const script = await (await fetch(`${site}/index.js`)).text();
    expect(script).toContain('"made"');
    expect(script).toContain('"one"');
    child.kill("SIGINT");
    expect(await child.exited).toBe(0);
  }, 10_000);

  test("gives a project without node_modules virtual radios", async () => {
    const root = path.join(workDir, "bare-radio");
    await Bun.write(path.join(root, "panio.config.ts"), configFor("picow"));
    await Bun.write(path.join(root, "src/main.ts"), RADIO_APP);
    const { child, url } = await spawnSim(root);
    const until = listen(url);
    await until(({ type }) => type === "wifi_http");
    const snapshot = (await (await fetch(`${url}/api/snapshot`)).json()) as SimSnapshot;
    expect(snapshot).toMatchObject({
      board: { id: "picow" },
      wifi: { connected: true, ssid: "home", ip: "192.168.4.2" },
      ble: {
        name: "panio",
        advertising: true,
        connected: false,
        characteristics: [
          { serviceUuid: "181a", uuid: "ff01", type: "bool", write: true },
          { serviceUuid: "181a", uuid: "ff02", type: "u32", notify: true },
        ],
      },
    });
    expect(snapshot.wifi?.exchanges[0]?.request.url).toBe("http://api.local/status");
    child.kill("SIGINT");
    expect(await child.exited).toBe(0);
  }, 30_000);
});
