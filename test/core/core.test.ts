import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmod, cp, mkdtemp, readdir, realpath, rm, stat, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BOARD_IDS,
  type BoardId,
  type CoreDevHandle,
  type FlasherClientOptions,
  type PackageInstallRequest,
  type PanioEvent,
  type ProgramReport,
  type SearchPaths,
  TEMPLATE_IDS,
  type TemplateId,
  build,
  check,
  describeBoard,
  dev,
  doctor,
  flash,
  initProject,
  listPorts,
  loadConfig,
  monitor,
  supportsTemplate,
} from "@0xp/panio";
import { Simulator } from "@0xp/panio/hal-sim";
import { Canvas } from "@0xp/panio/std/gfx";

import { buildFirmware } from "#builder";
import * as web from "#web";

import { linkBuildPackages, linkPanio, linkPreact } from "../link-panio.ts";
import { RADIO_APP } from "../radio-app.ts";

const ROOT = path.join(import.meta.dir, "../..");
const MOCK_HAL = path.join(ROOT, "test/runtime/mock_hal.c");
const SERIAL_PORT = "/dev/cu.usbmodem101";
const NO_TOOLCHAINS: SearchPaths = { cacheDir: "/nonexistent", path: "", fallbackRoots: [] };

type Files = Readonly<Record<string, string>>;
type EventOf<T extends PanioEvent["type"]> = Extract<PanioEvent, { readonly type: T }>;

const { boards: readiness, cacheDir } = await doctor({ projectRoot: ROOT, boards: BOARD_IDS });
const readyBoards = new Set(readiness.filter(({ ready }) => ready).map(({ board }) => board));
const WIFI_BOARDS = BOARD_IDS.filter((id) => describeBoard(id).wireless.includes("wifi"));
const testOn = (...boards: BoardId[]) => test.skipIf(boards.some((id) => !readyBoards.has(id)));

let workDir: string;
const savedCacheDir = process.env["PANIO_CACHE_DIR"];

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-core-")));
  const cache = path.join(workDir, "cache");
  await linkBuildPackages(cacheDir, cache);
  process.env["PANIO_CACHE_DIR"] = cache;
});

afterAll(async () => {
  if (savedCacheDir === undefined) delete process.env["PANIO_CACHE_DIR"];
  else process.env["PANIO_CACHE_DIR"] = savedCacheDir;
  await rm(workDir, { recursive: true });
});

/* ---- Helpers ---- */

async function write(root: string, files: Files): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await Bun.write(path.join(root, name), content);
  }
}

async function createProject(files: Files = {}): Promise<string> {
  const root = await mkdtemp(path.join(workDir, "project-"));
  await linkPanio(root);
  await write(root, files);
  return root;
}

function configFor(board: BoardId, extra = ""): string {
  return `import { defineConfig } from "@0xp/panio";
export default defineConfig({ board: "${board}", ${extra} });
`;
}

/** Concurrent blink, debounced button and serial log: exit criterion 1 of spec v0. */
function slice(button: string, extra = ""): string {
  return `import { board } from "@0xp/panio/board";
import { Program, log, ms, sleep } from "@0xp/panio/std/core";
import { Button } from "@0xp/panio/std/input";
import { Led } from "@0xp/panio/std/led";

const program = new Program(board, {
  state: { blinking: true },
  devices: {
    led: new Led(board.pins.LED),
    btn: new Button(board.pins.${button}, { pull: "up", debounceMs: 25 }),
  },
});

program.spawn(async () => {
  log("ready");
  while (true) {
    if (program.state.blinking) program.devices.led.toggle();
    await sleep(ms(250));
  }
});

program.on(program.devices.btn.press, () => {
  program.state.blinking = !program.state.blinking;
  log("pressed");
});
${extra}`;
}

function recorder() {
  const events: PanioEvent[] = [];
  return {
    events,
    onEvent: (event: PanioEvent) => void events.push(event),
    all: <T extends PanioEvent["type"]>(type: T) =>
      events.filter((event): event is EventOf<T> => event.type === type),
    /** Bounded by the timeout of the test. */
    until: async (condition: () => boolean) => {
      while (!condition()) await Bun.sleep(5);
    },
  };
}

function fakeFlasher(root: string, env: Record<string, string> = {}): FlasherClientOptions {
  return {
    binaryPath: process.execPath,
    args: ["run", path.join(ROOT, "test/flasher/fake-flasher.ts")],
    env: { FAKE_FLASHER_LOG: path.join(root, "commands.ndjson"), ...env },
  };
}

async function sentCommands(root: string): Promise<Record<string, unknown>[]> {
  const log = await Bun.file(path.join(root, "commands.ndjson")).text();
  return log
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

async function commandNames(root: string): Promise<unknown[]> {
  return (await sentCommands(root)).map(({ cmd }) => cmd);
}

/** Version 5 is the one that editors come with. */
function typecheck(root: string, project = ".", version: "typescript" | "ts5" = "typescript") {
  const tsc = path.join(ROOT, "node_modules", version, "bin/tsc");
  const { exitCode, stdout } = Bun.spawnSync([tsc, "--noEmit", "-p", project], { cwd: root });
  return { exitCode, stdout: stdout.toString() };
}

/* ---- Config ---- */

describe("loadConfig", () => {
  test("applies defaults and picks up edits of panio.config.ts", async () => {
    const root = await createProject({ "panio.config.ts": configFor("arduino-nano") });
    expect(await loadConfig(root)).toEqual({
      board: "arduino-nano",
      entry: "src/main.ts",
      serial: { baud: 115_200 },
      web: "src/web",
      api: { path: "src/api", prefix: "/api" },
      targets: ["arduino-nano"],
    });

    await write(root, { "panio.config.ts": configFor("esp32-c3", "serial: { baud: 9600 }") });
    expect(await loadConfig(root)).toMatchObject({ board: "esp32-c3", serial: { baud: 9600 } });
  });

  test("reads panio.config.json", async () => {
    const config = { board: "pico", entry: "src/app.ts", targets: ["esp32-c3", "pico"] };
    const root = await createProject({ "panio.config.json": JSON.stringify(config) });
    expect(await loadConfig(root)).toEqual({
      board: "pico",
      entry: "src/app.ts",
      serial: { baud: 115_200 },
      web: "src/web",
      api: { path: "src/api", prefix: "/api" },
      targets: ["pico", "esp32-c3"],
    });
  });

  test("keeps the size of the heap, also one that only fits another board", async () => {
    const root = await createProject({
      "panio.config.ts": configFor("arduino-nano", "memory: { heap: 65_536 }"),
    });
    expect(await loadConfig(root)).toMatchObject({ memory: { heap: 65_536 } });
  });

  test("normalizes the directories of the web server and accepts an empty prefix", async () => {
    const root = await createProject({
      "panio.config.ts": configFor(
        "picow",
        `web: "src//www/site/", api: { path: "src/routes/", prefix: "" }`,
      ),
    });
    const { api, web } = await loadConfig(root);
    expect({ api, web }).toEqual({
      api: { path: "src/routes", prefix: "" },
      web: "src/www/site",
    });
  });

  test.each([
    { entry: "./src/main.ts" },
    { entry: "src/lib/../main.ts" },
    { entry: "src/lib/./main.ts" },
    { entry: "src/lib\\main.ts" },
    { entry: "src/lib/.ts" },
    { api: null },
    { api: { path: null } },
    { web: null },
    { api: { prefix: null } },
    { api: { path: "./src/routes" } },
    { api: { path: "src/./routes" } },
    { api: { path: "src/routes\\other" } },
    { web: "src/www\\other" },
    { api: { prefix: "/v1/./api" } },
    { api: { prefix: "/api/.." } },
    { web: "src/API" },
    { api: { path: "src/Web/routes" } },
    { entry: "src/Web/main.ts" },
  ])("rejects invalid project paths and API values %j", async (fields) => {
    const root = await createProject({
      "panio.config.json": JSON.stringify({ board: "pico", ...fields }),
    });
    await expect(loadConfig(root)).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  test.each([
    ["an unknown board", `{ "board": "uno" }`, `"board" is "uno", expected one of pico, `],
    ["an unknown target", `{ "board": "pico", "targets": ["uno"] }`, `"targets[0]" is "uno"`],
    ["an entry outside src/", `{ "board": "pico", "entry": "src/../main.ts" }`, `"entry" is`],
    ["a baud rate in text", `{ "board": "pico", "serial": { "baud": "fast" } }`, `"serial.baud"`],
    ["memory that is no object", `{ "board": "pico", "memory": 256 }`, `"memory" must be`],
    ["an empty heap", `{ "board": "pico", "memory": { "heap": 0 } }`, `"memory.heap" is 0`],
    ["half a byte", `{ "board": "pico", "memory": { "heap": 1.5 } }`, `"memory.heap" is 1.5`],
    ["a heap in text", `{ "board": "pico", "memory": { "heap": "1" } }`, `"memory.heap" is "1"`],
    ["an api in text", `{ "board": "pico", "api": "src/api" }`, `"api" must be an object`],
    ["routes outside src/", `{ "board": "pico", "api": { "path": "api" } }`, `"api.path" is "api"`],
    ["routes in src/ itself", `{ "board": "pico", "api": { "path": "src/" } }`, `"api.path" is`],
    [
      "files behind ..",
      `{ "board": "pico", "web": "src/a/../www" }`,
      `"web" is "src/a/../www", expected a directory under src/`,
    ],
    [
      "pages among the routes",
      `{ "board": "pico", "web": "src/api/pages" }`,
      `"api.path" and "web" overlap: src/api and src/api/pages`,
    ],
    [
      "an entry among the pages",
      `{ "board": "pico", "entry": "src/web/main.ts" }`,
      `"entry" and "web" overlap: src/web/main.ts and src/web`,
    ],
    [
      "the folder that static files had",
      `{ "board": "pico", "web": "src/ui", "api": { "static": "src/www" } }`,
      `"api.static" was removed, move its files to src/ui/public`,
    ],
    [
      "a prefix that ends with a slash",
      `{ "board": "pico", "api": { "prefix": "/api/" } }`,
      `"api.prefix" is "/api/"`,
    ],
    [
      "a relative prefix",
      `{ "board": "pico", "api": { "prefix": "api" } }`,
      `"api.prefix" is "api"`,
    ],
    ["malformed JSON", `{ "board": `, "panio.config.json: "],
  ])("rejects %s", async (_, json, message) => {
    const root = await createProject({ "panio.config.json": json });
    const loading = loadConfig(root);
    await expect(loading).rejects.toMatchObject({ name: "ConfigError", code: "CONFIG_INVALID" });
    await expect(loading).rejects.toThrow(message);
  });

  test("rejects a module without a config, a syntax error and a missing file", async () => {
    const code = "CONFIG_INVALID";
    const empty = await createProject({ "panio.config.ts": "export const board = 1;\n" });
    await expect(loadConfig(empty)).rejects.toMatchObject({ code });
    const broken = await createProject({ "panio.config.ts": "export default {{;\n" });
    await expect(loadConfig(broken)).rejects.toMatchObject({ code });
    const missing = loadConfig(await createProject());
    await expect(missing).rejects.toMatchObject({ code: "CONFIG_NOT_FOUND" });
  });
});

/* ---- init and check ---- */

async function starterDisplay(projectRoot: string) {
  await using sim = await Simulator.start({ projectRoot, clock: "stepped" });
  await sim.send({ type: "step", ms: 200 });
  const snapshot = await sim.snapshot();
  return snapshot.displays[0];
}

async function claimedPins(projectRoot: string): Promise<string[]> {
  const source = await Bun.file(path.join(projectRoot, "src/main.ts")).text();
  return [...source.matchAll(/board\.pins\.(\w+)/gu)].map(([, name = ""]) => name);
}

/** Every name of the pins that carry the log and keep the board powered. */
function reservedNames(board: BoardId): string[] {
  const { pinAliases, pins } = describeBoard(board);
  const ids = ["TX", "RX", "POWER_HOLD"].map((alias) => pinAliases[alias]);
  const aliases = Object.keys(pinAliases).filter((alias) => ids.includes(pinAliases[alias]));
  return [...aliases, ...pins.filter(({ id }) => ids.includes(id)).map(({ name }) => name)];
}

async function expectStarterPasses(projectRoot: string, board: BoardId) {
  expect(typecheck(projectRoot)).toEqual({ exitCode: 0, stdout: "" });
  expect(typecheck(projectRoot, "test")).toEqual({ exitCode: 0, stdout: "" });
  expect(typecheck(projectRoot, "test", "ts5")).toEqual({ exitCode: 0, stdout: "" });
  const checked = await check({ projectRoot });
  expect(checked).toMatchObject({ ok: true, board, diagnostics: [], memory: { fits: true } });
  const tested = Bun.spawnSync([process.execPath, "test", "test/main.test.ts"], {
    cwd: projectRoot,
  });
  expect({ code: tested.exitCode, stderr: tested.stderr.toString() }).toMatchObject({ code: 0 });
}

describe("initProject", () => {
  test.each([...BOARD_IDS])(
    "scaffolds a project that typechecks and passes check: %s",
    async (board) => {
      const root = await createProject();
      const { events, onEvent } = recorder();
      const result = await initProject({ projectRoot: root, board }, onEvent);
      const names = [
        "package.json",
        "panio.config.ts",
        "tsconfig.json",
        "src/main.ts",
        "test/main.test.ts",
        "test/tsconfig.json",
      ];
      const files = names.map((name) => ({ path: path.join(root, name), created: true }));
      expect(result).toEqual({ board, files });
      expect(events).toEqual([
        ...files.map((file) => ({ type: "init_file" as const, ...file })),
        { type: "board_dts_written", path: path.join(root, ".panio/board.d.ts"), board },
      ]);
      expect(typecheck(root)).toEqual({ exitCode: 0, stdout: "" });

      const checked = await check({ projectRoot: root });
      expect(checked).toMatchObject({ ok: true, board, diagnostics: [], memory: { fits: true } });
    },
  );

  test.each([...TEMPLATE_IDS])(
    "template %s typechecks, checks, and passes its generated test",
    async (template) => {
      const root = await createProject();
      await linkPreact(root);
      const board = supportsTemplate(template, describeBoard("pico")) ? "pico" : "picow";
      await initProject({ projectRoot: root, board, template });
      await expectStarterPasses(root, board);
    },
  );

  test.each(WIFI_BOARDS)("api starter has one route and no diagnostics on %s", async (board) => {
    const root = await createProject();
    await initProject({ projectRoot: root, board, template: "api" });
    expect(typecheck(root)).toEqual({ exitCode: 0, stdout: "" });
    expect(await check({ projectRoot: root })).toMatchObject({
      ok: true,
      diagnostics: [],
      memory: { fits: true },
      report: { http: { routes: 1, assets: 0 } },
    });
  });

  test.each(["picow", "esp32-c6"] as const)("web-server starter serves on %s", async (board) => {
    const root = await createProject({ "src/web/index.html": "mine" });
    const { files } = await initProject({ projectRoot: root, board, template: "web-server" });
    expect(files.slice(3)).toEqual([
      { path: path.join(root, "src/main.ts"), created: true },
      { path: path.join(root, "test/main.test.ts"), created: true },
      { path: path.join(root, "test/tsconfig.json"), created: true },
      { path: path.join(root, "src/api/status/route.ts"), created: true },
      { path: path.join(root, "src/web/index.html"), created: false },
    ]);
    expect(await Bun.file(path.join(root, "src/web/index.html")).text()).toBe("mine");
    expect(typecheck(root)).toEqual({ exitCode: 0, stdout: "" });
    const { diagnostics, memory, report } = await check({ projectRoot: root });
    expect(diagnostics).toEqual([]);
    expect(memory?.fits).toBe(true);
    expect(memory?.items.map(({ name }) => name)).toContain("HTTP stack");
    expect(report?.http).toMatchObject({ routes: 1, assets: 2 });
  });

  test.each<[TemplateId, string, string]>([
    ["api", "hello", "src/app/index.ts"],
    ["web-server", "status", "src/site/index.html"],
    ["web-ui", "led", "src/site/main.tsx"],
  ])("%s starter follows the configured layout", async (template, route, linkingFile) => {
    const root = await createProject({
      "panio.config.ts": configFor(
        "picow",
        `entry: "src/app/index.ts", web: "src/site", api: { path: "src/routes", prefix: "/v1" }`,
      ),
    });
    await linkPreact(root);
    await initProject({ projectRoot: root, template });
    expect(await Bun.file(path.join(root, `src/routes/${route}/route.ts`)).exists()).toBe(true);
    const text = await Bun.file(path.join(root, linkingFile)).text();
    expect(text).toContain(`/v1/${route}`);
    expect(text).not.toContain(`/api/${route}`);
    await expectStarterPasses(root, "picow");
  });

  test.each(["src/web", "src/site"])("web-ui starter keeps types apart: %s", async (web) => {
    const root = await createProject({
      "panio.config.json": JSON.stringify({ board: "picow", web }),
    });
    await linkPreact(root);
    await initProject({ projectRoot: root, template: "web-ui" });
    expect(typecheck(root)).toEqual({ exitCode: 0, stdout: "" });
    expect(typecheck(root, web)).toEqual({ exitCode: 0, stdout: "" });

    await write(root, {
      "src/leak.ts": "document.title = Bun.version;",
      [`${web}/leak.ts`]: `import { board } from "@0xp/panio/board";\nboard.pins.LED;`,
    });
    expect(typecheck(root).stdout).toMatch(
      /^src\/leak\.ts\(1,1\): error TS\d+: .*\nsrc\/leak\.ts\(1,18\): error TS\d+: .*\n$/u,
    );
    expect(typecheck(root, web).stdout).toMatch(/^[^\n]+\/leak\.ts\(1,\d+\): .*\n$/u);
  });

  for (const board of ["picow", "esp32-c3"] as const) {
    testOn(board)(
      `web-ui starter builds its page into the firmware on ${board}`,
      async () => {
        const projectRoot = await createProject();
        await linkPreact(projectRoot);
        await initProject({ projectRoot, board, template: "web-ui" });
        await expectStarterPasses(projectRoot, board);
        expect(typecheck(projectRoot, "src/web")).toEqual({ exitCode: 0, stdout: "" });
        const result = await build({ projectRoot });
        if (!result.ok) throw new Error(result.message);
        expect(result.report?.http).toMatchObject({ routes: 1, assets: 4 });
      },
      120_000,
    );
  }

  test("web-server starter logs access point failure and leaves HTTP stopped", async () => {
    const projectRoot = await createProject();
    await initProject({ projectRoot, board: "picow", template: "web-server" });
    const entry = Bun.file(path.join(projectRoot, "src/main.ts"));
    await Bun.write(entry, (await entry.text()).replace("panio1234", "short"));
    await using sim = await Simulator.start({ projectRoot, clock: "stepped" });
    const { logs, httpServer } = await sim.snapshot();
    expect(logs.map(({ message }) => message)).toEqual(["io_error"]);
    expect(httpServer).toBeUndefined();
  });

  test.each<[TemplateId, string, Files]>([
    ["api", "requested", {}],
    ["web-server", "requested", {}],
    ["web-ui", "requested", {}],
    ["web-server", "configured", { "panio.config.json": `{ "board": "pico" }` }],
    ["web-server", "hoisted", { "panio.config.ts": configFor("pico") }],
  ])("%s starter leaves no files behind without Wi-Fi: %s board", async (template, kind, files) => {
    const root = await mkdtemp(path.join(await createProject(), "app-"));
    await write(root, files);
    const { events, onEvent } = recorder();
    const board = kind === "requested" ? "pico" : "picow";
    const installs: PackageInstallRequest[] = [];
    const init = initProject(
      {
        projectRoot: root,
        board,
        template,
        installPackages: async (request) => void installs.push(request),
      },
      onEvent,
    );
    await expect(init).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      message: expect.stringContaining("needs a board with Wi-Fi"),
    });
    expect(installs).toEqual([]);
    expect(events).toEqual([]);
    expect(await readdir(root)).toEqual(Object.keys(files));
  });

  test.each([
    ["esp32-c3-oled", "i2c0", "OLED_SDA", "OLED_SCL", [72, 40], [0, 16]],
    ["feather-rp2040", "i2c1", "GP2", "GP3", [128, 64], [8, 28]],
  ] as const)(
    "SSD1306 starter uses the display wiring on %s",
    async (board, bus, sda, scl, [width, height], [x, y]) => {
      const root = await createProject();
      await initProject({ projectRoot: root, board, template: "ssd1306" });
      const source = await Bun.file(path.join(root, "src/main.ts")).text();
      expect(source).toContain(`sda: board.pins.${sda},`);
      expect(source).toContain(`scl: board.pins.${scl},`);
      expect(await check({ projectRoot: root })).toMatchObject({ ok: true, diagnostics: [] });
      const greeting = new Canvas(width, height, "mono1");
      greeting.text(x, y, "Hello world!");
      expect(await starterDisplay(root)).toMatchObject({
        deviceId: `${bus}:0x3c`,
        width,
        height,
        displayOn: true,
        pixels: [...greeting.raw()],
      });
    },
  );

  test.each<[BoardId, TemplateId, readonly string[]]>([
    ["esp32", "empty", []],
    ["esp32", "button", ["LED", "GPIO4"]],
    ["esp32", "ssd1306", ["GPIO21", "GPIO22"]],
    ["esp32", "web-server", ["LED"]],
    ["m5stickc-plus2", "empty", []],
    ["m5stickc-plus2", "button", ["LED", "BTN_A"]],
    ["m5stickc-plus2", "ssd1306", ["GPIO32", "GPIO33"]],
    ["m5stickc-plus2", "web-server", ["LED"]],
  ])(
    "LX6 starter leaves the log UART and power hold alone: %s %s",
    async (board, template, pins) => {
      const projectRoot = await createProject();
      await initProject({ projectRoot, board, template });
      const claimed = await claimedPins(projectRoot);
      expect(claimed).toEqual([...pins]);
      expect(reservedNames(board).filter((name) => claimed.includes(name))).toEqual([]);
      await expectStarterPasses(projectRoot, board);
    },
  );

  for (const board of ["esp32", "m5stickc-plus2"] as const) {
    testOn(board)(
      `ST7789 starter fits classic ESP32 DRAM on ${board}`,
      async () => {
        const projectRoot = await createProject();
        await initProject({ projectRoot, board, template: "st7789" });
        await expectStarterPasses(projectRoot, board);
        const result = await build({ projectRoot });
        if (!result.ok) throw new Error(result.message);
        expect(result.firmware.artifactFormat).toBe("bin");
      },
      60_000,
    );
  }

  test("every exported std and hal module typechecks with the user tsconfig", async () => {
    const manifest: { readonly exports: Readonly<Record<string, unknown>> } = await Bun.file(
      path.join(ROOT, "package.json"),
    ).json();
    const specifiers = Object.keys(manifest.exports)
      .filter((key) => key === "./hal" || key === "./std" || key.startsWith("./std/"))
      .map((key) => `@0xp/panio${key.slice(1)}`);
    expect(specifiers.length).toBeGreaterThan(0);
    const imports = specifiers.map(
      (specifier, index) => `import * as m${index} from "${specifier}";`,
    );
    const uses = specifiers.map((_, index) => `m${index}`).join(", ");
    const root = await createProject({
      "tsconfig.json": JSON.stringify({ extends: "@0xp/panio/tsconfig.base.json" }, null, 2),
      "src/main.ts": `${imports.join("\n")}\nvoid [${uses}];\n`,
    });
    expect(typecheck(root)).toEqual({ exitCode: 0, stdout: "" });
  });

  test("templates without large RGB565 framebuffers pass check across families", async () => {
    const boards: readonly BoardId[] = [
      "esp32-c3",
      "arduino-nano",
      "arduino-micro",
      "arduino-uno-v2",
    ];
    const templates: readonly TemplateId[] = ["empty", "button", "ssd1306"];
    for (const board of boards) {
      for (const template of templates) {
        const root = await createProject();
        await initProject({ projectRoot: root, board, template });
        expect(typecheck(root)).toEqual({ exitCode: 0, stdout: "" });
        const checked = await check({ projectRoot: root });
        expect(checked).toMatchObject({ ok: true, board, diagnostics: [], memory: { fits: true } });
      }
    }
  });

  test("initializes package.json and installs packages according to existing manifest", async () => {
    const calls: PackageInstallRequest[] = [];
    const installPackages = async (request: PackageInstallRequest) => {
      calls.push(request);
    };
    const addTypes = ["bun", "add", "--dev", "@types/bun@^1.5.0"];

    const fresh = await mkdtemp(path.join(workDir, "fresh-"));
    await initProject({
      projectRoot: fresh,
      name: "My Great Project",
      board: "pico",
      targets: ["pico", "esp32-c3"],
      installPackages,
    });
    expect(await Bun.file(path.join(fresh, "package.json")).json()).toEqual({
      name: "my-great-project",
      private: true,
      type: "module",
      scripts: {
        dev: "panio dev",
        sim: "panio-sim",
        check: "panio check",
        build: "panio build",
        flash: "panio flash",
        monitor: "panio monitor",
        doctor: "panio doctor --install",
        test: "bun test",
      },
      devDependencies: { "@types/bun": "^1.5.0" },
    });
    expect(await Bun.file(path.join(fresh, "panio.config.ts")).text()).toContain(
      `targets: ["pico", "esp32-c3"]`,
    );
    expect(calls.splice(0)).toEqual([
      { projectRoot: fresh, command: ["bun", "add", "@0xp/panio"] },
    ]);

    const existingWithoutPanio = await mkdtemp(path.join(workDir, "existing-"));
    await write(existingWithoutPanio, {
      "package.json": JSON.stringify({ name: "custom", dependencies: {} }),
    });
    await initProject({ projectRoot: existingWithoutPanio, installPackages });
    expect(calls.splice(0)).toEqual([
      { projectRoot: existingWithoutPanio, command: ["bun", "add", "@0xp/panio"] },
      { projectRoot: existingWithoutPanio, command: addTypes },
    ]);

    const existingWithPanio = await createProject({
      "package.json": JSON.stringify({ name: "custom", dependencies: { "@0xp/panio": "^0.2.0" } }),
    });
    await initProject({ projectRoot: existingWithPanio, installPackages });
    expect(calls).toEqual([{ projectRoot: existingWithPanio, command: addTypes }]);
  });

  test("init keeps a linked panio", async () => {
    const commands: (readonly string[])[] = [];
    await initProject({
      projectRoot: await createProject({ "package.json": "{}" }),
      installPackages: async ({ command }) => void commands.push(command),
    });
    expect(commands).toEqual([["bun", "add", "--dev", "@types/bun@^1.5.0"]]);
  });

  test.each([
    [undefined, [["bun", "add", "@0xp/panio"]]],
    [
      {},
      [
        ["bun", "add", "@0xp/panio", "preact@^11.3.0"],
        ["bun", "add", "--dev", "@types/bun@^1.5.0"],
      ],
    ],
    [
      { dependencies: { "@0xp/panio": "^0.5.0" }, devDependencies: { "@types/bun": "1" } },
      [["bun", "add", "preact@^11.3.0"]],
    ],
    [
      { dependencies: { "@0xp/panio": "*", "@types/bun": "1" }, devDependencies: { preact: "10" } },
      [["bun", "install"]],
    ],
    [
      { dependencies: { "@0xp/panio": "*" }, optionalDependencies: { preact: "10" } },
      [["bun", "add", "--dev", "@types/bun@^1.5.0"]],
    ],
    [
      { name: "preact", dependencies: { "@0xp/panio": "*", "@types/bun": "1" } },
      [["bun", "add", "preact@^11.3.0"]],
    ],
  ])(
    "web-ui starter installs the packages that package.json does not name: %j",
    async (manifest, expected) => {
      const before = manifest && JSON.stringify(manifest);
      const root = await mkdtemp(path.join(workDir, "web-ui-"));
      await write(root, before === undefined ? {} : { "package.json": before });
      const commands: (readonly string[])[] = [];
      await initProject({
        projectRoot: root,
        board: "picow",
        template: "web-ui",
        installPackages: async (request) => void commands.push(request.command),
      });
      expect(commands).toEqual(expected);
      const after = Bun.file(path.join(root, "package.json"));
      if (before === undefined) {
        expect(await after.json()).toMatchObject({ dependencies: { preact: "^11.3.0" } });
      } else {
        expect(await after.text()).toBe(before);
      }
    },
  );

  test("keeps existing files and the configured board", async () => {
    const source = "// mine\n";
    const root = await createProject({
      "package.json": `{ "name": "mine" }`,
      "panio.config.json": `{ "board": "esp32-c3" }`,
      "src/main.ts": source,
      "test/tsconfig.json": "{}",
    });
    const { board, files } = await initProject({ projectRoot: root, installPackages: false });
    expect(board).toBe("esp32-c3");
    expect(files.map(({ created }) => created)).toEqual([false, false, true, false, true, false]);
    expect(await Bun.file(path.join(root, "src/main.ts")).text()).toBe(source);
    expect(await Bun.file(path.join(root, "test/tsconfig.json")).text()).toBe("{}");
    expect(await Bun.file(path.join(root, "panio.config.ts")).exists()).toBe(false);
  });

  test("the editor reports an unknown board in panio.config.ts and nothing else", async () => {
    const root = await createProject();
    await initProject({ projectRoot: root });
    await write(root, { "panio.config.ts": configFor("pica" as BoardId) });
    const { exitCode, stdout } = typecheck(root);
    expect(exitCode).not.toBe(0);
    expect(stdout.match(/error TS/gu)).toHaveLength(1);
    expect(stdout).toStartWith("panio.config.ts(2,");
  });
});

test("check reports the target board's memory and source positions", async () => {
  const root = await createProject({
    "panio.config.ts": configFor("pico"),
    "src/main.ts": slice("D2"),
  });
  const { events, onEvent } = recorder();
  const nano = await check({ projectRoot: root, board: "arduino-nano" }, onEvent);
  expect(nano).toMatchObject({ ok: true, board: "arduino-nano", diagnostics: [] });
  const report: ProgramReport | undefined = nano.report;
  expect(report).toMatchObject({
    cores: 1,
    events: 1,
    devices: [
      { name: "led", kind: "Led", pins: ["D13"] },
      { name: "btn", kind: "Button", pins: ["D2"] },
    ],
    memory: { sramLimitBytes: 2048, fits: true },
  });
  expect(events.map(({ type }) => type)).toEqual([
    "board_dts_written",
    "diagnostics",
    "memory_report",
  ]);

  const pico = await check({ projectRoot: root });
  expect(pico.ok).toBe(false);
  expect(pico.report).toBeUndefined();
  expect(pico.diagnostics).toContainEqual(
    expect.objectContaining({ file: "src/main.ts", line: 10, code: "TS2339" }),
  );
});

test("a watched function or condition with a wrong value is reported where it stands", async () => {
  const mistakes = `program.watch(
  () => program.state.xs,
  () => log("changed"),
);
program.when(() => program.state.xs.length, () => log("met"));
`;
  const root = await createProject({
    "panio.config.ts": configFor("arduino-nano"),
    "tsconfig.json": `{ "extends": "@0xp/panio/tsconfig.base.json" }`,
    "src/main.ts": slice("D2", mistakes).replace("blinking: true", "blinking: true, xs: [1]"),
  });
  const { diagnostics } = await check({ projectRoot: root });
  expect(diagnostics.at(-1)?.message).toEndWith("'number' is not assignable to type 'boolean'.");
  for (const version of ["typescript", "ts5"] as const) {
    const { stdout } = typecheck(root, ".", version);
    expect(stdout.match(/^src\/main\.ts\(\d+,\d+\)/gmu)).toEqual([
      "src/main.ts(27,3)",
      "src/main.ts(30,20)",
    ]);
  }
});

test("check reads unsaved files instead of the ones on disk", async () => {
  const saved = slice("D2");
  const root = await createProject({
    "panio.config.ts": configFor("arduino-nano"),
    "src/main.ts": saved,
  });
  const edited = await check({
    projectRoot: root,
    virtualFiles: {
      "src/main.ts": `import { STEP } from "./step.ts";\n${saved}log(STEP);\n`,
      "src/step.ts": "export const STEP: string = 5;\n",
    },
  });
  expect(edited.ok).toBe(false);
  expect(edited.diagnostics).toEqual([
    expect.objectContaining({ file: "src/step.ts", line: 1, code: "TS2322" }),
  ]);
  expect(await readdir(path.join(root, "src"))).toEqual(["main.ts"]);
  expect(await Bun.file(path.join(root, "src/main.ts")).text()).toBe(saved);
  expect(await check({ projectRoot: root })).toMatchObject({ ok: true, diagnostics: [] });
});

test("check writes board.d.ts only when its content changes", async () => {
  const root = await createProject({
    "panio.config.ts": configFor("arduino-nano"),
    "src/main.ts": slice("D2"),
  });
  const file = path.join(root, ".panio/board.d.ts");
  const { onEvent, all } = recorder();
  await check({ projectRoot: root }, onEvent);
  await utimes(file, 0, 0);
  const { ino } = await stat(file);
  await check({ projectRoot: root }, onEvent);
  expect(await stat(file)).toMatchObject({ ino, mtimeMs: 0 });

  await check({ projectRoot: root, board: "arduino-micro" }, onEvent);
  expect((await stat(file)).mtimeMs).toBeGreaterThan(0);
  expect(all("board_dts_written").map(({ board }) => board)).toEqual([
    "arduino-nano",
    "arduino-micro",
  ]);
});

/* ---- listPorts ---- */

test("listPorts filters by board and reports a missing flasher", async () => {
  const flasherOptions = fakeFlasher(await createProject());
  const portsOf = async (board?: BoardId) => {
    const result = await listPorts(board, flasherOptions);
    if (!result.ok) throw new Error(result.message);
    return result.value.map(({ port }) => port);
  };
  expect(await portsOf()).toEqual([SERIAL_PORT, "/Volumes/RPI-RP2"]);
  expect(await portsOf("pico")).toEqual(["/Volumes/RPI-RP2"]);
  expect(await portsOf("arduino-nano")).toEqual([]);
  expect(await listPorts("pico", { binaryPath: "/nonexistent/panio-flasher" })).toMatchObject({
    ok: false,
    code: "BINARY_NOT_FOUND",
  });
});

/* ---- build ---- */

describe("build", () => {
  testOn("esp32-c3")(
    "ESP32 HTTP sources can include the shared network headers",
    async () => {
      const root = await createProject({
        "app.c": "int http_port(void);\nvoid app_main(void) { (void)http_port(); }\n",
        "runtime/http/panio_http.c":
          '#include "panio_net_lwip.h"\nint http_port(void) { return NET_PORT; }\n',
        "runtime/net/panio_net_lwip.h": "#define NET_PORT 80\n",
      });
      const result = await buildFirmware({
        board: "esp32-c3",
        features: { http: true },
        runtimeDir: path.join(root, "runtime"),
        appSource: path.join(root, "app.c"),
        outDir: path.join(root, "build"),
      });
      expect(result.artifactFormat).toBe("bin");
    },
    60_000,
  );

  test("edits under .well-known change the firmware fingerprint", async () => {
    const asset = "src/web/public/.well-known/service";
    const projectRoot = await createProject({
      "panio.config.ts": configFor("picow"),
      "src/main.ts": slice("GP15"),
      [asset]: "one",
    });
    const options = { projectRoot, target: "host", hostHalSources: [MOCK_HAL] } as const;
    const manifest = Bun.file(path.join(projectRoot, "build/picow/manifest.json"));
    expect(await build(options)).toMatchObject({ ok: true });
    const before = await manifest.json();
    await write(projectRoot, { [asset]: "two" });
    expect(await build(options)).toMatchObject({ ok: true });
    expect((await manifest.json()).fingerprint).not.toBe(before.fingerprint);
  }, 30_000);

  testOn("arduino-nano")(
    "arduino-nano meets the footprint and rebuild targets",
    async () => {
      const root = await createProject({
        "panio.config.ts": configFor("arduino-nano"),
        "src/main.ts": slice("D2"),
      });
      const { onEvent, all } = recorder();
      const cold = await build({ projectRoot: root }, onEvent);
      if (!cold.ok) throw new Error(cold.message);
      const { firmware } = cold;
      expect(firmware.artifactPath).toBe(path.join(root, "build/arduino-nano/arduino-nano.hex"));
      expect(await Bun.file(firmware.artifactPath).text()).toEndWith(":00000001FF\n");
      expect(firmware.sramBytes).toBeLessThan(1024);
      expect(firmware.flashBytes).toBeLessThan(8192);
      expect(all("build_event").map(({ event }) => event.type)).toContain("artifact_ready");
      expect(all("build_complete")).toEqual([
        { type: "build_complete", board: "arduino-nano", result: firmware },
      ]);

      await write(root, { "src/main.ts": slice("D2").replace("ms(250)", "ms(125)") });
      const startedAt = performance.now();
      const warm = await build({ projectRoot: root });
      const warmMs = performance.now() - startedAt;
      expect(warm).toMatchObject({ ok: true, firmware: { halCacheHit: true } });
      expect(warmMs).toBeLessThan(1500);
      const estimate = cold.memory?.totalSramBytes;
      console.log(
        `arduino-nano: sram ${firmware.sramBytes} B (estimate ${estimate} B), ` +
          `flash ${firmware.flashBytes} B, warm build() ${warmMs.toFixed(0)} ms`,
      );
    },
    60_000,
  );

  const SPAWN1 = `program.spawn1(async () => { while (true) { log("core 1"); await sleep(ms(1000)); } });\n`;
  const BOARDS: readonly (readonly [BoardId, string, string])[] = [
    ["esp32-c3", "GPIO9", ""],
    ["esp32-s3", "GPIO0", SPAWN1],
    ["arduino-micro", "D2", ""],
    ["arduino-uno-v2", "D2", ""],
  ];

  testOn(...BOARDS.map(([board]) => board))(
    "builds every target into its own directory",
    async () => {
      const targets = BOARDS.map(([board]) => board);
      const root = await createProject({
        "panio.config.ts": configFor("esp32-c3", `targets: ${JSON.stringify(targets)}`),
      });
      for (const [board, button, extra] of BOARDS) {
        await write(root, { "src/main.ts": slice(button, extra) });
        const cold = await build({ projectRoot: root, board });
        if (!cold.ok) throw new Error(cold.message);
        const startedAt = performance.now();
        const warm = await build({ projectRoot: root, board });
        const warmMs = performance.now() - startedAt;
        const { sramBytes, flashBytes, artifactPath, durationMs } = cold.firmware;
        expect(warm).toMatchObject({ ok: true, firmware: { halCacheHit: true } });
        expect(path.dirname(artifactPath)).toBe(path.join(root, "build", board));
        expect(sramBytes).toBeLessThan(describeBoard(board).sramBytes);
        expect(flashBytes).toBeLessThan(describeBoard(board).flashBytes);
        console.log(
          `${board}: sram ${sramBytes} B, flash ${flashBytes} B, ` +
            `cold ${durationMs.toFixed(0)} ms, warm build() ${warmMs.toFixed(0)} ms`,
        );
      }
      const built = await readdir(path.join(root, "build"));
      expect(built.toSorted()).toEqual(targets.toSorted());
      const sources = targets.map((board) =>
        Bun.file(path.join(root, "build", board, "app.c")).text(),
      );
      expect(new Set(await Promise.all(sources)).size).toBe(targets.length);
    },
    120_000,
  );

  test("builds pico for this machine, which flash does not mistake for firmware", async () => {
    const root = await createProject({
      "panio.config.ts": configFor("pico"),
      "src/main.ts": slice("GP15", SPAWN1),
    });
    const result = await build({ projectRoot: root, target: "host", hostHalSources: [MOCK_HAL] });
    expect(result).toMatchObject({
      ok: true,
      firmware: { artifactFormat: "executable", artifactPath: path.join(root, "build/pico/pico") },
    });

    const flashed = await flash({ projectRoot: root, search: NO_TOOLCHAINS });
    expect(flashed).toMatchObject({ ok: false, code: "TOOLCHAIN_MISSING" });
  }, 30_000);

  test("does not run GCC on a program with errors", async () => {
    const root = await createProject({
      "panio.config.ts": configFor("arduino-nano"),
      "src/main.ts": slice("D99"),
    });
    const { events, onEvent } = recorder();
    const result = await build({ projectRoot: root }, onEvent);
    expect(result).toMatchObject({ ok: false, code: "COMPILE_FAILED", board: "arduino-nano" });
    expect(result.diagnostics[0]).toMatchObject({ file: "src/main.ts", severity: "error" });
    expect(events.map(({ type }) => type)).toEqual(["board_dts_written", "diagnostics"]);
    expect(await readdir(root)).not.toContain("build");
  });

  test("reports a missing toolchain", async () => {
    const root = await createProject();
    await initProject({ projectRoot: root, board: "arduino-nano" });
    const { onEvent, all } = recorder();
    const result = await build({ projectRoot: root, search: NO_TOOLCHAINS }, onEvent);
    expect(result).toMatchObject({ ok: false, code: "TOOLCHAIN_MISSING" });
    expect(all("error")).toMatchObject([
      { code: "TOOLCHAIN_MISSING", message: expect.stringContaining("avr-gcc") },
    ]);
  });
});

/* ---- Radios ---- */

describe("radios", () => {
  async function radioProject(board: BoardId): Promise<string> {
    return createProject({ "panio.config.ts": configFor(board), "src/main.ts": RADIO_APP });
  }

  async function buildFor(board: BoardId, projectRoot: string) {
    const result = await build({ projectRoot });
    if (!result.ok) throw new Error(result.message);
    const { flashBytes, sramBytes, durationMs } = result.firmware;
    console.log(
      `${board}: flash ${flashBytes} B, sram ${sramBytes} B, ${durationMs.toFixed(0)} ms`,
    );
    return result.firmware;
  }

  for (const board of ["esp32-c3", "esp32-s3"] as const) {
    testOn(board)(
      `${board} firmware holds both radio stacks`,
      async () => {
        const root = await radioProject(board);
        const cold = await buildFor(board, root);
        const image = await Bun.file(cold.artifactPath).bytes();
        expect(image[0x1_0000]).toBe(0xe9);
        expect(cold.flashBytes).toBeLessThan(describeBoard(board).flashBytes);
        expect(cold.sramBytes).toBeLessThan(describeBoard(board).sramBytes);
        expect(await buildFor(board, root)).toMatchObject({ halCacheHit: true });
      },
      120_000,
    );
  }

  testOn("esp32-c3")(
    "an app without radios does not pay for them",
    async () => {
      const board = "esp32-c3";
      const files = { "panio.config.ts": configFor(board), "src/main.ts": slice("GPIO9") };
      const wired = await buildFor(board, await createProject(files));
      const radio = await buildFor(board, await radioProject(board));
      expect(wired.halArchive).not.toBe(radio.halArchive);
      expect(wired.flashBytes).toBeLessThan(220_000);
      expect(wired.sramBytes).toBeLessThan(64_000);
      expect(radio.flashBytes).toBeGreaterThan(1_000_000);
      expect(radio.sramBytes).toBeGreaterThan(100_000);
    },
    120_000,
  );

  test.each<BoardId>(["pico", "arduino-nano"])(
    "%s has none, which check and build report before GCC runs",
    async (board) => {
      const projectRoot = await radioProject(board);
      const { name } = describeBoard(board);
      const { onEvent, all } = recorder();
      const checked = await check({ projectRoot });
      /* Reaching the builder would end in TOOLCHAIN_MISSING. */
      const built = await build({ projectRoot, search: NO_TOOLCHAINS }, onEvent);
      expect(checked.ok).toBe(false);
      expect(built).toMatchObject({ ok: false, code: "COMPILE_FAILED" });
      expect(all("build_event")).toEqual([]);
      for (const { diagnostics } of [checked, built]) {
        const missing = diagnostics.filter(({ code }) => code === "NO_RADIO");
        expect(missing.map(({ message }) => message)).toEqual([
          `${name} has no Wi-Fi radio`,
          `${name} has no BLE radio`,
        ]);
      }
    },
  );

  test("builds a picow app with both radios for this machine", async () => {
    const root = await radioProject("picow");
    const result = await build({ projectRoot: root, target: "host", hostHalSources: [MOCK_HAL] });
    expect(result).toMatchObject({ ok: true, firmware: { artifactFormat: "executable" } });
    expect(await Bun.file(path.join(root, "build/picow/manifest.json")).json()).toMatchObject({
      target: "host",
      features: { wifi: true, ble: true },
    });
  }, 30_000);
});

/* ---- flash ---- */

/** Load a private copy afresh each time, as after upgrading panio in place. */
async function flashWithInstalledPackage(root: string) {
  const script = `
    import { flash } from "@0xp/panio";
    const spawn = Bun.spawn;
    let ranGcc = false;
    Bun.spawn = (cmd, options) => {
      if (Array.isArray(cmd) && cmd[0].endsWith("gcc")) ranGcc = true;
      return spawn(cmd, options);
    };
    const result = await flash({projectRoot: process.cwd(), flasherOptions: ${JSON.stringify(fakeFlasher(root))}});
    if (!result.ok) throw new Error(result.message);
    if (!result.rebuilt && ranGcc) throw new Error("GCC ran on a cache hit");
    console.log(result.rebuilt);
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: root, stderr: "inherit" });
  const result = await child.stdout.text();
  expect(await child.exited).toBe(0);
  return result.trim();
}

testOn("arduino-nano")(
  "flash notices changes to the installed runtime, generated C and build flags without a project edit",
  async () => {
    const root = await mkdtemp(path.join(workDir, "upgrade-"));
    await write(root, { "panio.config.ts": configFor("arduino-nano"), "src/main.ts": slice("D2") });
    const pkg = path.join(root, "node_modules/@0xp/panio");
    for (const entry of ["package.json", "runtime", "packages"]) {
      await cp(path.join(ROOT, entry), path.join(pkg, entry), { recursive: true });
    }
    await symlink(path.join(ROOT, "node_modules"), path.join(pkg, "node_modules"), "junction");
    expect(await flashWithInstalledPackage(root)).toBe("true");
    expect(await flashWithInstalledPackage(root)).toBe("false");
    const plan = "packages/builder/src/plan-avr.ts";
    const edits = [
      ["runtime/rt/panio_rt.c", "\n", "\n\n"],
      [
        "packages/compiler/src/emit/program.ts",
        '#include "panio_gen.h"',
        '#include  "panio_gen.h"',
      ],
      [plan, "appFlags: flags", 'appFlags: [...flags, "-DNEW_FLAG"]'],
      [plan, '"-Wl,--relax"', '"-Wl,--relax,--no-undefined"'],
    ] as const;
    for (const [name, before, after] of edits) {
      const file = path.join(pkg, name);
      const source = await Bun.file(file).text();
      expect(source).toContain(before);
      await Bun.write(file, source.replace(before, after));
      expect(await flashWithInstalledPackage(root)).toBe("true");
    }
    expect(await flashWithInstalledPackage(root)).toBe("false");
  },
  60000,
);

testOn("arduino-nano")(
  "flash rebuilds a 0.4.1 manifest once",
  async () => {
    const root = await createProject({
      "panio.config.ts": configFor("arduino-nano"),
      "src/main.ts": slice("D2"),
    });
    const options = { projectRoot: root, flasherOptions: fakeFlasher(root) };
    expect(await build(options)).toMatchObject({ ok: true });
    const file = path.join(root, "build/arduino-nano/manifest.json");
    const { fingerprint, target, features, artifact } = await Bun.file(file).json();
    await Bun.write(file, JSON.stringify({ fingerprint, target, features, artifact }));
    expect(await flash(options)).toMatchObject({ ok: true, rebuilt: true });
    expect(await flash(options)).toMatchObject({ ok: true, rebuilt: false });
  },
  60000,
);

testOn("arduino-nano")(
  "flash builds only when the project changed",
  async () => {
    const root = await createProject({
      "panio.config.ts": configFor("arduino-nano"),
      "src/main.ts": slice("D2"),
    });
    const { events, onEvent, all } = recorder();
    const options = { projectRoot: root, flasherOptions: fakeFlasher(root) };
    const artifactPath = path.join(root, "build/arduino-nano/arduino-nano.hex");
    const flashAgain = async (extra = {}) => {
      events.length = 0;
      const result = await flash({ ...options, ...extra }, onEvent);
      if (!result.ok) throw new Error(result.message);
      return result.rebuilt;
    };

    const first = await flash(options, onEvent);
    const completed = { type: "flash_complete", bytes: 4096, durationMs: 1200, port: "/dev/auto" };
    const board = "arduino-nano";
    expect(first).toEqual({
      ok: true,
      board,
      artifactPath,
      rebuilt: true,
      completed,
    } as typeof first);
    expect(all("build_complete")).toHaveLength(1);
    expect(all("flash_progress").map(({ event }) => event.stage)).toEqual([
      "connect",
      "write",
      "write",
      "verify",
    ]);
    expect(events.at(-1)).toEqual({
      type: "flash_complete",
      board,
      event: completed,
    } as PanioEvent);

    expect(await flashAgain({ port: "/dev/ttyUSB0" })).toBe(false);
    expect(new Set(events.map(({ type }) => type))).toEqual(
      new Set(["flash_progress", "flash_complete"]),
    );
    expect((await sentCommands(root)).at(-1)).toMatchObject({
      cmd: "flash",
      artifact: artifactPath,
      port: "/dev/ttyUSB0",
    });

    expect(await flashAgain({ forceBuild: true })).toBe(true);
    await write(root, { "src/main.ts": slice("D3") });
    expect(await flashAgain()).toBe(true);
    expect(await flashAgain()).toBe(false);
    await write(root, { "src/unrelated.ts": "export const x = 1;\n" });
    expect(await flashAgain()).toBe(true);
    await write(root, { "src/web/public/index.html": "<h1>panio</h1>" });
    expect(await flashAgain()).toBe(true);
    expect(await flashAgain()).toBe(false);
    await rm(artifactPath);
    expect(await flashAgain()).toBe(true);

    const missing = await flash({ ...options, port: "/dev/missing" }, onEvent);
    expect(missing).toMatchObject({ ok: false, code: "PORT_NOT_FOUND" });
    expect(events.at(-1)).toMatchObject({ type: "error", code: "PORT_NOT_FOUND" });
  },
  60_000,
);

testOn("picow")(
  "flash builds again after a package that a page uses has changed",
  async () => {
    const projectRoot = await createProject();
    await initProject({ projectRoot, board: "picow", template: "api", installPackages: false });
    const greeter = "node_modules/greeter/index.js";
    await write(projectRoot, {
      "node_modules/greeter/package.json": `{ "name": "greeter", "main": "index.js" }`,
      [greeter]: `export const greeting = "one";`,
      "node_modules/greeter/index.d.ts": "export const greeting: string;",
      "src/web/index.html": `<script type="module" src="./main.ts"></script>`,
      "src/web/main.ts": `import { greeting } from "greeter"; document.title = greeting;`,
    });
    const flashAgain = async () => {
      const result = await flash({ projectRoot, flasherOptions: fakeFlasher(projectRoot) });
      if (!result.ok) throw new Error(result.message);
      return result.rebuilt;
    };
    expect(await flashAgain()).toBe(true);
    expect(await flashAgain()).toBe(false);
    await write(projectRoot, { [greeter]: `export const greeting = "two";` });
    expect(await flashAgain()).toBe(true);
    expect(await flashAgain()).toBe(false);
    await write(projectRoot, { "src/web/main.ts": "document.title = 'three';" });
    expect(await flashAgain()).toBe(true);
  },
  60_000,
);

/* ---- monitor ---- */

describe("monitor", () => {
  async function monitored(board: BoardId, env?: Record<string, string>) {
    const config = { "panio.config.ts": configFor(board, "serial: { baud: 57600 }") };
    const root = await createProject(config);
    return { projectRoot: root, flasherOptions: fakeFlasher(root, env) };
  }

  test("finds the serial port, streams and stops", async () => {
    const options = await monitored("esp32-c3");
    const { events, onEvent, all, until } = recorder();
    const session = await monitor(options, onEvent);
    await until(() => all("serial_data").some(({ event }) => event.line === "back"));
    expect(events[0]).toEqual({
      type: "serial_state",
      event: { type: "serial_state", connected: true, port: SERIAL_PORT },
    });

    await session.stop();
    expect(await session.done).toEqual({ ok: true, value: undefined });
    expect(all("serial_state").at(-1)?.event.connected).toBe(false);
    expect(await sentCommands(options.projectRoot)).toEqual([
      { cmd: "detect", board: "esp32-c3" },
      { cmd: "monitor", port: SERIAL_PORT, baud: 57_600, reconnect: true },
      { cmd: "stop" },
    ]);
  });

  test("stops on an AbortSignal", async () => {
    const options = await monitored("arduino-nano");
    const { onEvent, all, until } = recorder();
    const controller = new AbortController();
    const { signal } = controller;
    const session = await monitor({ ...options, port: "/dev/ttyUSB0", signal }, onEvent);
    await until(() => all("serial_data").length > 0);
    controller.abort();
    expect(await session.done).toEqual({ ok: true, value: undefined });

    const late = await monitor({ ...options, port: "/dev/ttyUSB0", signal });
    expect(await late.done).toEqual({ ok: true, value: undefined });
  });

  test("lists the candidates when several ports match, and fails when none does", async () => {
    const other = "/dev/cu.usbmodem102";
    const { onEvent, all } = recorder();
    const two = await monitored("esp32-c3", { FAKE_FLASHER_EXTRA_PORT: other });
    const ambiguous = await monitor(two, onEvent);
    expect(await ambiguous.done).toMatchObject({
      ok: false,
      code: "PORT_AMBIGUOUS",
      candidates: [{ port: SERIAL_PORT }, { port: other }],
    });
    expect(all("error")).toMatchObject([{ code: "PORT_AMBIGUOUS" }]);

    const none = await monitor(await monitored("pico"));
    expect(await none.done).toMatchObject({ ok: false, code: "PORT_NOT_FOUND" });
  });
});

/* ---- dev ---- */

describe("dev", () => {
  /** Longer than the debounce and a whole cycle. */
  const SETTLE_MS = 800;
  let handle: CoreDevHandle | undefined;

  afterEach(async () => {
    await handle?.stop();
    handle = undefined;
  });

  async function startDev(board: BoardId, button: string, extra = {}) {
    const root = await createProject({
      "panio.config.ts": configFor(board),
      "src/main.ts": slice(button),
    });
    const events = recorder();
    const options = { projectRoot: root, flasherOptions: fakeFlasher(root), ...extra };
    const session = await dev(options, events.onEvent);
    handle = session;
    const stages = () => events.all("dev_cycle").map(({ cycle, stage }) => `${cycle} ${stage}`);
    const reached = async (stage: string) => events.until(() => stages().includes(stage));
    return { root, session, stages, reached, ...events };
  }

  testOn("arduino-nano")(
    "keeps the monitor through a broken edit and reflashes a good one",
    async () => {
      const { root, session, stages, reached, events, all, until } = await startDev(
        "arduino-nano",
        "D2",
      );
      await reached("1 watching");
      expect(stages()).toEqual(["1 rebuilding", "1 flashing", "1 monitoring", "1 watching"]);
      await until(() => all("serial_data").some(({ event }) => event.line === "back"));

      await write(root, { "src/main.ts": slice("D99") });
      await reached("2 watching");
      expect(stages().slice(4)).toEqual(["2 rebuilding", "2 error", "2 watching"]);
      expect(all("diagnostics").at(-1)?.diagnostics[0]).toMatchObject({ file: "src/main.ts" });
      expect(await commandNames(root)).toEqual(["flash", "monitor"]);

      await write(root, { "panio.config.ts": configFor("uno" as BoardId) });
      await reached("3 watching");
      expect(all("error").at(-1)).toMatchObject({ code: "CONFIG_INVALID" });
      expect(await commandNames(root)).toEqual(["flash", "monitor"]);

      await write(root, {
        "panio.config.ts": configFor("arduino-nano"),
        "src/main.ts": slice("D3"),
      });
      await reached("4 watching");
      expect(stages().slice(-4)).toEqual([
        "4 rebuilding",
        "4 flashing",
        "4 monitoring",
        "4 watching",
      ]);
      const built = events.findLastIndex(({ type }) => type === "build_complete");
      const disconnected = events.findLastIndex(
        (event) => event.type === "serial_data" && event.event.line === "unfinished",
      );
      expect(built).toBeGreaterThan(0);
      expect(disconnected).toBeGreaterThan(built);

      await session.stop();
      await session.done;
      expect(await sentCommands(root)).toMatchObject([
        { cmd: "flash", port: null },
        { cmd: "monitor", port: "/dev/auto", baud: 115_200 },
        { cmd: "stop" },
        { cmd: "flash", port: "/dev/auto" },
        { cmd: "monitor", port: "/dev/auto" },
        { cmd: "stop" },
      ]);
    },
    60_000,
  );

  testOn("arduino-nano")(
    "rebuilds after edits of a page, and keeps the firmware through a broken one",
    async () => {
      using bundled = spyOn(web, "bundleWeb");
      const { root, stages, reached, all } = await startDev("arduino-nano", "D2");
      await reached("1 watching");
      await write(root, {
        "src/web/index.html": `<script type="module" src="./main.ts"></script>`,
        "src/web/main.ts": "document.title = 'one';",
      });
      await reached("2 watching");
      expect(stages().slice(4)).toEqual([
        "2 rebuilding",
        "2 flashing",
        "2 monitoring",
        "2 watching",
      ]);
      await write(root, { "src/web/main.ts": `import "./more.ts";` });
      await reached("3 watching");
      expect(stages().slice(8)).toEqual(["3 rebuilding", "3 error", "3 watching"]);
      expect(all("diagnostics").at(-1)?.diagnostics).toContainEqual(
        expect.objectContaining({ file: "src/web/main.ts", code: "WEB_BUNDLE" }),
      );
      await write(root, { "src/web/more.ts": "document.title = 'two';" });
      await reached("4 watching");
      expect(stages()).toContain("4 flashing");
      expect(bundled).toHaveBeenCalledTimes(4);
    },
    60_000,
  );

  testOn("arduino-nano")(
    "merges edits made during a cycle and ignores saves without changes",
    async () => {
      const controller = new AbortController();
      const { signal } = controller;
      const { root, session, stages, reached } = await startDev("arduino-nano", "D2", { signal });
      await reached("1 rebuilding");
      await write(root, { "src/main.ts": slice("D3") });
      await write(root, { "src/main.ts": slice("D4") });
      await reached("2 watching");
      const app = await Bun.file(path.join(root, "build/arduino-nano/app.c")).text();
      expect(app).toContain(".pin = 4,");
      await write(root, { "src/main.ts": slice("D4") });
      await Bun.sleep(SETTLE_MS);
      expect(stages().at(-1)).toBe("2 watching");

      controller.abort();
      await session.done;
      expect((await commandNames(root)).at(-1)).toBe("stop");
    },
    60_000,
  );

  testOn("esp32-c3")(
    "looks for the serial port after flashing a USB drive",
    async () => {
      const port = "/Volumes/RPI-RP2";
      const { root, session, reached } = await startDev("esp32-c3", "GPIO9", { port });
      await reached("1 watching");
      await write(root, { "src/main.ts": slice("GPIO3") });
      await reached("2 watching");
      await session.stop();
      expect(await sentCommands(root)).toMatchObject([
        { cmd: "flash", port },
        { cmd: "detect", board: "esp32-c3" },
        { cmd: "monitor", port: SERIAL_PORT },
        { cmd: "stop" },
        { cmd: "flash", port: SERIAL_PORT },
        { cmd: "monitor", port: SERIAL_PORT },
        { cmd: "stop" },
      ]);
    },
    60_000,
  );

  testOn("arduino-nano")(
    "retries after a failed flash",
    async () => {
      const port = "/dev/missing";
      const { root, stages, reached, all } = await startDev("arduino-nano", "D2", { port });
      await reached("1 watching");
      await Bun.sleep(SETTLE_MS);
      const { length } = all("error");
      expect(all("error")[0]).toMatchObject({ code: "PORT_NOT_FOUND" });
      await write(root, { "src/main.ts": slice("D2") });
      await reached(`${length + 1} error`);
      expect(stages()).not.toContain("1 monitoring");
    },
    60_000,
  );
});

/* ---- doctor ---- */

describe("doctor", () => {
  test("reports configured boards and a missing flasher binary", async () => {
    const targets = `targets: ["arduino-nano", "arduino-micro"]`;
    const root = await createProject({ "panio.config.ts": configFor("arduino-nano", targets) });
    const { events, onEvent } = recorder();
    const binaryPath = path.join(root, "panio-flasher");
    const options = { projectRoot: root, flasherOptions: { binaryPath } };
    const report = await doctor({ ...options, search: NO_TOOLCHAINS }, onEvent);
    const missing = ["avr-gcc", "avr-libc"];
    expect(report).toMatchObject({
      ok: false,
      boards: [
        { board: "arduino-nano", ready: false, missing },
        { board: "arduino-micro", ready: false, missing },
      ],
      flasher: { ok: false, code: "BINARY_NOT_FOUND" },
    });
    expect(events).toEqual([{ type: "doctor_report", report }]);
  });

  test("install downloads avr-gcc before avr-libc", async () => {
    const root = await createProject();
    const search = { ...NO_TOOLCHAINS, cacheDir: path.join(root, "cache") };
    const offline = async () => new Response(null, { status: 503 });
    const fetching = spyOn(globalThis, "fetch").mockImplementation(
      offline as unknown as typeof fetch,
    );
    const { events, onEvent } = recorder();
    try {
      const boards: BoardId[] = ["arduino-nano", "arduino-micro"];
      const installing = doctor({ projectRoot: root, boards, install: true, search }, onEvent);
      await expect(installing).rejects.toThrow("answered 503");
    } finally {
      fetching.mockRestore();
    }
    expect(events).toMatchObject([
      {
        type: "build_event",
        board: "arduino-nano",
        event: { type: "install_start", id: "avr-gcc" },
      },
    ]);
  });
});

/* ---- Zero Python ---- */

testOn("arduino-nano")(
  "doctor, build and flash never start Python",
  async () => {
    const root = await createProject({
      "panio.config.ts": configFor("arduino-nano"),
      "src/main.ts": slice("D2"),
      "run.ts": `import { build, doctor, flash } from "@0xp/panio";
const flasherOptions = ${JSON.stringify(fakeFlasher(workDir))};
const projectRoot = import.meta.dir;
const { ok: ready } = await doctor({ projectRoot, flasherOptions });
const built = await build({ projectRoot });
const flashed = await flash({ projectRoot, flasherOptions, forceBuild: true });
console.log(JSON.stringify({ ready, built: built.ok, flashed: flashed.ok, python: Bun.which("python3") }));
`,
    });
    const poison = path.join(root, "poison");
    const marker = path.join(root, "python-was-started");
    for (const name of ["python", "python3"]) {
      const file = path.join(poison, name);
      await Bun.write(file, `#!/bin/sh\necho "$0 $*" >> "${marker}"\nexit 99\n`);
      await chmod(file, 0o755);
    }
    const child = Bun.spawnSync([process.execPath, path.join(root, "run.ts")], {
      env: {
        ...process.env,
        PATH: `${poison}:${process.env["PATH"]}`,
        PANIO_CACHE_DIR: path.join(root, "cache"),
      },
    });
    expect(child.stderr.toString()).toBe("");
    expect(JSON.parse(child.stdout.toString())).toEqual({
      ready: true,
      built: true,
      flashed: true,
      python: path.join(poison, "python3"),
    });
    expect(await Bun.file(marker).exists()).toBe(false);
  },
  60_000,
);
