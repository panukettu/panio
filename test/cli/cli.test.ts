import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BOARD_IDS,
  type BoardId,
  type FlasherClientOptions,
  type SearchPaths,
  describeBoard,
  doctor,
  listProjectBoards,
} from "@0xp/panio";

import { type CliRuntime, runCli } from "#cli";

import pkg from "../../package.json" with { type: "json" };
import { linkPanio } from "../link-panio.ts";

const ROOT = path.join(import.meta.dir, "../..");
const CLI = path.join(ROOT, "packages/cli/src/index.ts");
const FAKE_FLASHER = path.join(ROOT, "test/flasher/fake-flasher.ts");
const SERIAL_PORT = "/dev/cu.usbmodem101";
const NO_TOOLCHAINS: SearchPaths = { cacheDir: "/nonexistent", path: "", fallbackRoots: [] };
const NO_FLASHER: FlasherClientOptions = { binaryPath: "/nonexistent/panio-flasher" };

const { boards: readiness } = await doctor({ projectRoot: ROOT, boards: BOARD_IDS });
const isNanoReady = readiness.some(({ board, ready }) => board === "arduino-nano" && ready);
const testOnNano = test.skipIf(!isNanoReady);

let workDir: string;
const savedCacheDir = process.env["PANIO_CACHE_DIR"];

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-cli-")));
  process.env["PANIO_CACHE_DIR"] = path.join(workDir, "cache");
});

afterAll(async () => {
  if (savedCacheDir === undefined) delete process.env["PANIO_CACHE_DIR"];
  else process.env["PANIO_CACHE_DIR"] = savedCacheDir;
  await rm(workDir, { recursive: true });
});

/* ---- Helpers ---- */

/** An empty directory in which `@0xp/panio/*` resolves. */
async function createDir(): Promise<string> {
  const root = await mkdtemp(path.join(workDir, "project-"));
  await linkPanio(root);
  return root;
}

async function createProject(board: BoardId): Promise<string> {
  const cwd = await createDir();
  expect(await run(["init", "--board", board], { cwd })).toMatchObject({ code: 0, stderr: "" });
  return cwd;
}

async function breakSource(root: string): Promise<void> {
  const file = path.join(root, "src/main.ts");
  await Bun.write(file, (await Bun.file(file).text()).replace("= !program", "= 5 + !program"));
}

function start(args: readonly string[], runtime: CliRuntime = {}) {
  const output = { stdout: "", stderr: "" };
  let isRunning = true;
  const exited = runCli(args, {
    cwd: workDir,
    stdout: (text) => void (output.stdout += text),
    stderr: (text) => void (output.stderr += text),
    ...runtime,
  }).finally(() => {
    isRunning = false;
  });
  /** Bounded by the timeout of the test. */
  const until = async (text: string) => {
    while (!output.stdout.includes(text)) {
      if (!isRunning) throw new Error(`ended without "${text}": ${JSON.stringify(output)}`);
      await Bun.sleep(5);
    }
  };
  return { output, exited, until };
}

async function run(args: readonly string[], runtime: CliRuntime = {}) {
  const { output, exited } = start(args, runtime);
  return { code: await exited, ...output };
}

/** Throws unless every line is a JSON object. */
function records(stdout: string): Record<string, unknown>[] {
  expect(stdout).toEndWith("\n");
  return stdout
    .trimEnd()
    .split("\n")
    .map((line) => {
      expect(line).toStartWith("{");
      return JSON.parse(line);
    });
}

const typesOf = (stdout: string) => records(stdout).map(({ type }) => type);
const count = (text: string, part: string) => text.split(part).length - 1;

function fakeFlasher(root: string, env: Record<string, string> = {}): FlasherClientOptions {
  return {
    binaryPath: process.execPath,
    args: ["run", FAKE_FLASHER],
    env: { FAKE_FLASHER_LOG: path.join(root, "commands.ndjson"), ...env },
  };
}

async function sentCommands(root: string): Promise<Record<string, unknown>[]> {
  return records(await Bun.file(path.join(root, "commands.ndjson")).text());
}

/* ---- Command line ---- */

describe("command line", () => {
  test("shows the usage and the version", async () => {
    const help = await run(["--help"]);
    expect(help).toMatchObject({ code: 0, stderr: "" });
    const names = help.stdout.matchAll(/^ {2}([a-z]+)/gmu).map(([, name]) => name);
    expect([...names]).toEqual([
      "init",
      "boards",
      "ports",
      "check",
      "build",
      "size",
      "flash",
      "monitor",
      "dev",
      "doctor",
    ]);
    const monitorHelp = await run(["monitor", "-h"]);
    expect(monitorHelp.code).toBe(0);
    expect(monitorHelp.stdout).toContain("--baud");
    expect(monitorHelp.stdout).not.toContain("--force");
    expect(await run(["--version"])).toEqual({ code: 0, stdout: `${pkg.version}\n`, stderr: "" });
    expect(records((await run(["--json", "-v"])).stdout)).toEqual([
      { type: "version", version: pkg.version },
    ]);
    expect(typesOf((await run(["build", "--help", "--json"])).stdout)).toEqual(["help"]);
  });

  test.each([
    [[], "missing command"],
    [["upload"], `unknown command "upload"`],
    [["build", "--fast"], "Unknown option '--fast'"],
    [["size", "--force"], `"size" does not accept --force`],
    [["build", "--port", "/dev/x"], `"build" does not accept --port`],
    [["check", "pico"], `"check" does not accept the argument "pico"`],
    [["init", "my-app", "extra"], `"init" does not accept the argument "extra"`],
    [["init", "--board", "uno"], `unknown board "uno"`],
    [["init", "--template", "unknown"], `unknown template "unknown"`],
    [["boards", "uno"], `unknown board "uno"`],
    [["check", "--board", "uno"], `unknown board "uno"`],
    [["ports", "pico"], `"ports" does not accept the argument "pico"`],
    [["monitor", "--baud", "fast"], `--baud is "fast"`],
    [["monitor", "--baud", "0"], `--baud is "0"`],
    [["monitor", "--baud", "9600.5"], `--baud is "9600.5"`],
    [["monitor", "--baud"], "argument missing"],
  ])("rejects %j", async (args, message) => {
    const text = await run(args);
    expect(text).toMatchObject({ code: 2, stdout: "" });
    expect(text.stderr).toStartWith("error: ");
    expect(text.stderr).toContain(message);

    const json = await run(["--json", ...args]);
    expect(json).toMatchObject({ code: 2, stderr: "" });
    expect(records(json.stdout)).toEqual([
      { type: "error", code: "INVALID_ARGS", message: expect.stringContaining(message) },
    ]);
  });
});

test("a command listens to the signal only while it runs", async () => {
  const { signal } = new AbortController();
  expect(await run(["boards"], { signal })).toMatchObject({ code: 0 });
  expect(getEventListeners(signal, "abort")).toEqual([]);

  const aborted = await run(["boards"], { signal: AbortSignal.abort() });
  expect(aborted).toEqual({ code: 130, stdout: "", stderr: "" });
});

/* ---- boards ---- */

describe("boards", () => {
  test("lists every board", async () => {
    const { code, stdout } = await run(["boards"]);
    expect(code).toBe(0);
    const ids = stdout.trimEnd().split("\n").slice(1);
    expect(ids.map((line) => line.split(" ")[0])).toEqual([...BOARD_IDS]);
    expect(stdout).toMatch(
      /^pico +Raspberry Pi Pico +rp2040 .* 264 KB +2 MB +rp2 +uf2-picoboot$/mu,
    );
  });

  test("shows the pinout and names the pins of each bus", async () => {
    const { code, stdout } = await run(["boards", "pico"]);
    expect(code).toBe(0);
    expect(stdout).toMatch(/^GP25 +LED +gpio pwm led$/mu);
    expect(stdout).toMatch(/^i2c0 +sda +GP0 GP4 GP8 GP12 GP16 GP20 GP28$/mu);
    expect(stdout).toMatch(/^Protocol +uf2-picoboot$/mu);
  });

  test("prints manifests with --json on either side of the command", async () => {
    const all = await run(["boards", "--json"]);
    expect(records(all.stdout)).toEqual(JSON.parse(JSON.stringify(listProjectBoards())));
    const one = await run(["--json", "boards", "pico"]);
    expect(records(one.stdout)).toEqual([JSON.parse(JSON.stringify(describeBoard("pico")))]);
  });
});

/* ---- ports ---- */

describe("ports", () => {
  test("lists the ports of every board or of one", async () => {
    const runtime = { flasherOptions: fakeFlasher(await createDir()) };
    expect(await run(["ports"], runtime)).toEqual({
      code: 0,
      stdout: [
        "PORT                 KIND        BOARD                                   USB ID     DEVICE",
        "/dev/cu.usbmodem101  serial      esp32-s3, esp32-c3, esp32-c6, esp32-c5  303a:1001  Espressif USB JTAG/serial debug unit",
        "/Volumes/RPI-RP2     uf2_volume  pico, picow",
        "",
      ].join("\n"),
      stderr: "",
    });
    const json = await run(["ports", "--board", "esp32-c3", "--json"], runtime);
    expect(json).toMatchObject({ code: 0, stderr: "" });
    expect(records(json.stdout)).toEqual([
      {
        type: "ports",
        ports: [
          {
            port: SERIAL_PORT,
            kind: "serial",
            vid: 0x303a,
            pid: 0x1001,
            manufacturer: "Espressif",
            product: "USB JTAG/serial debug unit",
            serialNumber: "AA:BB",
            boardHints: ["esp32-s3", "esp32-c3", "esp32-c6", "esp32-c5"],
          },
        ],
      },
    ]);
  });

  test("reports that nothing is connected", async () => {
    const args = ["ports", "--board", "arduino-nano"];
    const runtime = { flasherOptions: fakeFlasher(await createDir()) };
    const text = await run(args, runtime);
    expect(text).toEqual({ code: 0, stdout: "no ports detected\n", stderr: "" });
    const json = await run([...args, "--json"], runtime);
    expect(json).toEqual({ code: 0, stdout: `{"type":"ports","ports":[]}\n`, stderr: "" });
  });

  test("reports a missing flasher", async () => {
    const message = "no executable flasher at /nonexistent/panio-flasher";
    const text = await run(["ports"], { flasherOptions: NO_FLASHER });
    expect(text).toMatchObject({ code: 1, stdout: "" });
    expect(text.stderr).toStartWith(`error: ${message}`);
    const json = await run(["ports", "--json"], { flasherOptions: NO_FLASHER });
    expect(json).toMatchObject({ code: 1, stderr: "" });
    expect(records(json.stdout)).toEqual([
      { type: "error", code: "BINARY_NOT_FOUND", message: expect.stringContaining(message) },
    ]);
  });
});

/* ---- init and check ---- */

describe("init and check", () => {
  test("creates a project that passes, and keeps it", async () => {
    const cwd = await createDir();
    const created = await run(["init"], { cwd });
    expect(created).toEqual({
      code: 0,
      stdout: [
        "created package.json",
        "created panio.config.ts",
        "created tsconfig.json",
        "created src/main.ts",
        "created test/main.test.ts",
        "created test/tsconfig.json",
        "generated .panio/board.d.ts for pico",
        "",
      ].join("\n"),
      stderr: "",
    });
    const kept = await run(["init", "--board", "esp32-c3"], { cwd });
    expect(kept.stdout).toBe(
      "kept package.json\nkept panio.config.ts\nkept tsconfig.json\nkept src/main.ts\nkept test/main.test.ts\nkept test/tsconfig.json\n",
    );

    const checked = await run(["check"], { cwd });
    expect(checked).toMatchObject({ code: 0, stderr: "" });
    expect(checked.stdout).toMatch(/^SRAM estimate: \d+ of 270336 B \(\d\.\d%\)$/mu);
    expect(checked.stdout).not.toContain("HTTP:");
    const main = path.join(cwd, "src/main.ts");
    const source = await Bun.file(main).text();
    const table = "const steps = [2, 3, 5] as const;\nfor (const step of steps) log(`${step}`);\n";
    await Bun.write(main, source + table);
    const listed = await run(["check"], { cwd });
    expect(listed.stdout).toMatch(/^ARRAY +TYPE +STORAGE +SIZE\nsteps +i32\[3\] +flash +12 B$/mu);
    const config = path.join(cwd, "panio.config.ts");
    const heap = "memory: { heap: 512 },\n});";
    await Bun.write(config, (await Bun.file(config).text()).replace(/\}\);/u, heap));
    const open = "const all: number[] = [];\nprogram.every(ms(5), () => {\n  all.push(1);\n});\n";
    await Bun.write(main, source + open);
    expect((await run(["check"], { cwd })).stdout).toMatch(/^all +i32\[\] +heap +-$/mu);

    const json = await run(["check", "--board", "arduino-nano", "--json"], { cwd });
    expect(json).toMatchObject({ code: 0, stderr: "" });
    expect(records(json.stdout)).toMatchObject([
      { type: "board_dts_written", board: "arduino-nano" },
      { type: "diagnostics", diagnostics: [] },
      { type: "memory_report", board: "arduino-nano" },
    ]);
  });

  test("supports named project, multi-board flags, and --template", async () => {
    const parent = await mkdtemp(path.join(workDir, "named-"));
    const installed: string[][] = [];
    const result = await run(
      ["init", "mygreatproject", "--board", "pico,esp32-c3", "--template", "empty"],
      {
        cwd: parent,
        installPackages: async ({ command }) => {
          installed.push([...command]);
        },
      },
    );
    expect(result).toMatchObject({ code: 0, stderr: "" });
    const root = path.join(parent, "mygreatproject");
    expect(await Bun.file(path.join(root, "package.json")).json()).toMatchObject({
      name: "mygreatproject",
    });
    expect(await Bun.file(path.join(root, "panio.config.ts")).text()).toContain(
      `targets: ["pico", "esp32-c3"]`,
    );
    expect(await Bun.file(path.join(root, "src/main.ts")).text()).toContain(
      `new Program(board, {})`,
    );
    expect(installed).toEqual([["bun", "add", "@0xp/panio"]]);
  });

  test("prompts interactively for missing name, boards, and template", async () => {
    const parent = await mkdtemp(path.join(workDir, "interactive-"));
    const asked: string[] = [];
    const installed: string[][] = [];
    const result = await run(["init"], {
      cwd: parent,
      installPackages: async ({ command }) => {
        installed.push([...command]);
      },
      prompt: {
        text: async (question) => {
          asked.push(question);
          return "smart-bot";
        },
        multiSelect: async (question, choices) => {
          asked.push(question);
          return choices
            .filter(({ value }) => value === "pico" || value === "arduino-nano")
            .map(({ value }) => value);
        },
        select: async (question, choices) => {
          asked.push(question);
          return choices.find(({ value }) => value === "ssd1306")?.value;
        },
      },
    });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(asked).toEqual(["Project name?", "Boards?", "Template?"]);
    const root = path.join(parent, "smart-bot");
    expect(await Bun.file(path.join(root, "package.json")).json()).toMatchObject({
      name: "smart-bot",
    });
    expect(await Bun.file(path.join(root, "panio.config.ts")).text()).toContain(
      `targets: ["pico", "arduino-nano"]`,
    );
    expect(await Bun.file(path.join(root, "src/main.ts")).text()).toContain("SSD1306");
    expect(installed).toEqual([["bun", "add", "@0xp/panio"]]);
  });

  test("skips project name prompt when package.json exists and skips template prompt when given", async () => {
    const cwd = await mkdtemp(path.join(workDir, "existing-pkg-"));
    await Bun.write(
      path.join(cwd, "package.json"),
      JSON.stringify({ name: "existing", dependencies: { "@0xp/panio": "^0.2.0" } }),
    );
    const asked: string[] = [];
    const installed: string[][] = [];
    const result = await run(["init", "--template", "button"], {
      cwd,
      installPackages: async ({ command }) => {
        installed.push([...command]);
      },
      prompt: {
        text: async (question) => {
          asked.push(question);
          return "unused";
        },
        multiSelect: async (question, choices) => {
          asked.push(question);
          return choices.filter(({ value }) => value === "esp32-c3").map(({ value }) => value);
        },
        select: async (question, choices) => {
          asked.push(question);
          return choices.find(({ value }) => value === "empty")?.value;
        },
      },
    });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(asked).toEqual(["Boards?"]);
    expect(await Bun.file(path.join(cwd, "src/main.ts")).text()).toContain("Button");
    expect(installed).toEqual([["bun", "add", "--dev", "@types/bun@^1.5.0"]]);
  });

  test.each<[BoardId, readonly string[]]>([
    ["picow", ["api", "web-server", "web-ui"]],
    ["pico", []],
  ])("offers the Wi-Fi templates interactively on %s: %p", async (board, wifiTemplates) => {
    const cwd = await createDir();
    const offered: string[] = [];
    await run(["init"], {
      cwd,
      prompt: {
        text: async () => ".",
        multiSelect: async (_, choices) =>
          choices.filter(({ value }) => value === board).map(({ value }) => value),
        select: async (_, choices) => {
          offered.push(...choices.map(({ value }) => value));
          return undefined;
        },
      },
    });
    expect(offered).toEqual(["empty", "blinker", "button", "ssd1306", "st7789", ...wifiTemplates]);
  });

  test.each([{ args: ["init"] }, { args: ["init", "--board", "pico"] }])(
    "offers web-server for an existing Wi-Fi config with %p",
    async ({ args }) => {
      const cwd = await createDir();
      await Bun.write(path.join(cwd, "panio.config.ts"), 'export default { board: "picow" };');
      const result = await run(args, {
        cwd,
        prompt: {
          text: async () => ".",
          multiSelect: async () => undefined,
          select: async (_, choices) => choices.find(({ value }) => value === "web-server")?.value,
        },
      });
      expect(result).toMatchObject({ code: 0, stderr: "" });
      expect(await Bun.file(path.join(cwd, "src/api/status/route.ts")).exists()).toBe(true);
    },
  );

  test.each(["api", "web-server", "web-ui"])(
    "--template %s offers only Wi-Fi boards",
    async (template) => {
      const cwd = await createDir();
      const wifi = listProjectBoards().filter(({ wireless }) => wireless.includes("wifi"));
      const offered: string[] = [];
      const selected: string[] = [];
      const result = await run(["init", "--template", template], {
        cwd,
        installPackages: async () => undefined,
        prompt: {
          text: async () => ".",
          multiSelect: async (_, choices, initial = []) => {
            offered.push(...choices.map(({ value }) => value));
            selected.push(...initial);
            return initial;
          },
          select: async () => undefined,
        },
      });
      expect(offered).toEqual(wifi.map(({ id }) => id));
      expect(selected).toEqual(offered.slice(0, 1));
      expect(result).toMatchObject({ code: 0, stderr: "" });
    },
  );

  test("init can install the package needed to load an existing TypeScript config", async () => {
    const cwd = await mkdtemp(path.join(workDir, "uninstalled-"));
    await Bun.write(
      path.join(cwd, "panio.config.ts"),
      `import { defineConfig } from "@0xp/panio";
export default defineConfig({ board: "picow", entry: "src/app.ts" });`,
    );
    const result = await run(["init"], {
      cwd,
      installPackages: async ({ projectRoot }) => linkPanio(projectRoot),
      prompt: {
        text: async () => ".",
        multiSelect: async () => undefined,
        select: async (_, choices) => choices.find(({ value }) => value === "blinker")?.value,
      },
    });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(await Bun.file(path.join(cwd, "src/app.ts")).text()).toContain("Raspberry Pi Pico W");
  });

  test("points at errors from the working directory", async () => {
    const cwd = await createProject("pico");
    await breakSource(cwd);
    const diagnostic = /^src\/main\.ts:13:25: error \[TS2365\]: Operator '\+' cannot be applied/mu;
    const inside = await run(["check"], { cwd });
    expect(inside.code).toBe(1);
    expect(inside.stdout).toMatch(diagnostic);
    const outside = await run(["check", "--dir", path.basename(cwd)]);
    expect(outside.stdout).toStartWith(`${path.basename(cwd)}/src/main.ts:13:25: error [TS2365]`);
    const json = await run(["check", "--json"], { cwd });
    expect(json.code).toBe(1);
    expect(records(json.stdout)[0]).toMatchObject({
      type: "diagnostics",
      diagnostics: [{ file: "src/main.ts", line: 13, col: 25, code: "TS2365" }],
    });
  });

  test("a broken build prints the diagnostic and nothing after it", async () => {
    const cwd = await createProject("arduino-nano");
    await breakSource(cwd);
    const { code, stdout, stderr } = await run(["build"], { cwd });
    expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
    expect(count(stdout, "error")).toBe(1);
    expect(stdout.trimEnd().split("\n").at(-1)).toStartWith("src/main.ts:13:25: error");
  });

  test.each(["check", "build", "size", "flash", "monitor", "dev"])(
    "%s reports a missing and an invalid config",
    async (command) => {
      const cwd = await createDir();
      const missing = await run([command], { cwd });
      expect(missing).toMatchObject({ code: 1, stdout: "" });
      expect(missing.stderr).toBe(
        `error: no panio.config.ts or panio.config.json in ${await realpath(cwd)}\n`,
      );
      await Bun.write(path.join(cwd, "panio.config.json"), `{ "board": "uno" }`);
      const invalid = await run([command, "--json"], { cwd });
      expect(invalid).toMatchObject({ code: 1, stderr: "" });
      expect(records(invalid.stdout)).toMatchObject([{ type: "error", code: "CONFIG_INVALID" }]);
    },
  );
});

async function createHttpProject(): Promise<string> {
  const cwd = await createProject("picow");
  const main = `import { board } from "@0xp/panio/board";
    import { Program } from "@0xp/panio/std";
    import { HttpServer } from "@0xp/panio/std/http";
    const server = new HttpServer(board.wifi, {
      maxConnections: 3, rxBufferSize: 4096, txBufferSize: 512
    });
    export const program = new Program(board, { devices: { server } });`;
  const route = `import { Response } from "@0xp/panio/std/http";
    export function GET() { return new Response("ok"); }`;
  await Bun.write(path.join(cwd, "src/main.ts"), main);
  await Bun.write(path.join(cwd, "src/api/ping.ts"), route);
  return cwd;
}

test("check and build summarize HTTP routes, assets and server limits", async () => {
  const cwd = await createHttpProject();
  const index = path.join(cwd, "src/web/public/index.html");
  await Bun.write(index, "a".repeat(1536));

  const checked = await run(["check"], { cwd });
  expect(checked.code).toBe(0);
  expect(checked.stdout).toContain(
    "HTTP: 1 route, 2 assets (1.5 KB), max 3 connections, RX 4096 B, TX 512 B\n",
  );
  const json = await run(["check", "--json"], { cwd });
  expect(typesOf(json.stdout)).toEqual(["diagnostics", "memory_report"]);

  await Bun.write(index, "home");
  const built = await run(["build"], { cwd, search: NO_TOOLCHAINS });
  expect(built.stdout).toContain(
    "HTTP: 1 route, 2 assets (4 B), max 3 connections, RX 4096 B, TX 512 B\n",
  );
});

/* ---- build ---- */

describe("build", () => {
  test("reports a project directory that does not exist", async () => {
    const args = ["build", "--dir", "/nonexistent"];
    const message = "no panio.config.ts or panio.config.json in /nonexistent";
    expect(await run(args)).toEqual({ code: 1, stdout: "", stderr: `error: ${message}\n` });
    const json = await run([...args, "--json"]);
    expect(json).toMatchObject({ code: 1, stderr: "" });
    expect(records(json.stdout)).toEqual([{ type: "error", code: "CONFIG_NOT_FOUND", message }]);
  });

  testOnNano(
    "prints the memory usage once",
    async () => {
      const cwd = await createProject("arduino-nano");
      const { code, stdout, stderr } = await run(["build"], { cwd });
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      expect(stdout).toMatch(/^Flash +\d+ B +32768 B +\d+\.\d%$/mu);
      expect(stdout).toMatch(/^SRAM +\d+ B +2048 B +\d+\.\d%$/mu);
      expect(count(stdout, "MEMORY")).toBe(1);
      expect(stdout).toContain("created build/arduino-nano/arduino-nano.hex (");

      const json = await run(["build", "--json"], { cwd });
      expect(json).toMatchObject({ code: 0, stderr: "" });
      const events = records(json.stdout);
      expect(events.at(-1)).toMatchObject({ type: "build_complete", board: "arduino-nano" });
    },
    60_000,
  );

  test("reports a missing toolchain once", async () => {
    const cwd = await createProject("arduino-nano");
    const { code, stderr } = await run(["build"], { cwd, search: NO_TOOLCHAINS });
    expect(code).toBe(1);
    expect(stderr).toMatch(/^error: avr-gcc \S+ is not installed\n$/u);
  });
});

describe("size", () => {
  testOnNano(
    "shows warnings and over-capacity usage while JSON stays one event",
    async () => {
      const cwd = await createProject("arduino-nano");
      const logs = Array.from({ length: 80 }, (_, i) => `log("${"a".repeat(430)}${i}");`).join(
        "\n",
      );
      await Bun.write(
        path.join(cwd, "src/main.ts"),
        `import { board } from "@0xp/panio/board";
import { Program, log, ms } from "@0xp/panio/std";
const p = new Program(board, {state:{n:0}});
p.every(ms(10),()=>{ ${logs} while(true){ p.state.n+=1; } });`,
      );
      const text = await run(["size"], { cwd });
      expect(text.code).toBe(0);
      expect(text.stderr + text.stdout).toContain("BLOCKING_LOOP");
      expect(text.stdout).not.toContain("SRAM estimate");
      expect(text.stdout).toMatch(/^Limit +32768 B +1[1-9]\d\.\d%/mu);
      const json = await run(["size", "--json"], { cwd });
      expect(json.stderr).toBe("");
      expect(records(json.stdout)).toMatchObject([
        { type: "size", report: { flashLimit: 32768, sramLimit: 2048 } },
      ]);
    },
    60000,
  );

  testOnNano(
    "prints two tables or one JSON event, including on the first build",
    async () => {
      const cwd = await createProject("pico");
      const args = ["size", "--board", "arduino-nano", "--dir", cwd];
      const json = await run(["--json", ...args]);
      expect(json).toMatchObject({ code: 0, stderr: "" });
      expect(records(json.stdout)).toMatchObject([
        {
          type: "size",
          board: "arduino-nano",
          report: {
            groups: expect.arrayContaining([expect.objectContaining({ name: "Your code" })]),
            items: expect.arrayContaining([
              expect.objectContaining({
                name: "every handler",
                source: { file: "src/main.ts", line: 12, col: 1 },
              }),
            ]),
          },
        },
      ]);
      const text = await run(args, { cwd });
      expect(text).toMatchObject({ code: 0, stderr: "" });
      expect(text.stdout).toContain("compiling app.c");
      expect(text.stdout).toMatch(/^Limit +32768 B/mu);
      expect(text.stdout).toMatch(/^GROUP +FLASH +SHARE +SRAM +SHARE/mu);
      expect(text.stdout).toMatch(/^Your code +\d+ B +[\d.]+% +\d+ B +[\d.]+%$/mu);
      expect(text.stdout).toMatch(/^ITEM +FLASH +SRAM +GROUP +SOURCE$/mu);
      expect(text.stdout).toMatch(/^every handler +.*src\/main.ts:12:1$/mu);
      expect(text.stdout).not.toMatch(/tick_|notify_|fn_|poll_task_/u);
      await breakSource(cwd);
      const failure = await run([...args, "--json"]);
      expect(failure.code).toBe(1);
      expect(typesOf(failure.stdout)).toEqual(["diagnostics"]);
    },
    60_000,
  );

  test("reports a missing toolchain once", async () => {
    const cwd = await createProject("arduino-nano");
    const failure = await run(["size", "--json"], { cwd, search: NO_TOOLCHAINS });
    expect(failure.code).toBe(1);
    expect(records(failure.stdout)).toMatchObject([{ type: "error", code: "TOOLCHAIN_MISSING" }]);
  });
});

/* ---- flash, monitor and dev ---- */

describe("flash", () => {
  testOnNano(
    "builds when needed and reports the result once",
    async () => {
      const cwd = await createProject("arduino-nano");
      const runtime = { cwd, flasherOptions: fakeFlasher(cwd) };
      const first = await run(["flash", "--port", "/dev/ttyUSB0"], runtime);
      expect(first).toMatchObject({ code: 0, stderr: "" });
      expect(first.stdout).toContain("MEMORY");
      expect(first.stdout).toEndWith(
        "connect 100%\nwrite 0%\nwrite 100%\nverify 100%\nflashed 4 KB to /dev/ttyUSB0 in 1.2 s\n",
      );
      expect((await run(["flash"], runtime)).stdout).not.toContain("MEMORY");
      expect((await run(["flash", "--force"], runtime)).stdout).toContain("MEMORY");

      const json = await run(["flash", "--json"], runtime);
      expect(json).toMatchObject({ code: 0, stderr: "" });
      expect(new Set(typesOf(json.stdout))).toEqual(new Set(["flash_progress", "flash_complete"]));

      const missing = await run(["flash", "--port", "/dev/missing"], runtime);
      expect(missing).toMatchObject({ code: 1, stderr: "error: /dev/missing does not exist\n" });
      const missingJson = await run(["flash", "--port", "/dev/missing", "--json"], runtime);
      expect(missingJson).toMatchObject({ code: 1, stderr: "" });
      expect(records(missingJson.stdout)).toEqual([
        { type: "error", code: "PORT_NOT_FOUND", message: "/dev/missing does not exist" },
      ]);
    },
    60_000,
  );
});

describe("monitor", () => {
  test("streams with UTC timestamps until the signal", async () => {
    const cwd = await createProject("esp32-c3");
    const controller = new AbortController();
    const { signal } = controller;
    const runtime = { cwd, signal, flasherOptions: fakeFlasher(cwd) };
    const { output, exited, until } = start(["monitor", "--baud", "9600"], runtime);
    await until("back");
    controller.abort();
    expect(await exited).toBe(0);
    expect(output).toEqual({
      stdout: [
        `connected to ${SERIAL_PORT}`,
        "[00:00:00.001] boot ✓",
        `disconnected from ${SERIAL_PORT}`,
        `connected to ${SERIAL_PORT}`,
        "[00:00:00.002] back",
        "[00:00:00.003] unfinished",
        `disconnected from ${SERIAL_PORT}`,
        "",
      ].join("\n"),
      stderr: "",
    });
    expect(await sentCommands(cwd)).toMatchObject([
      { cmd: "detect", board: "esp32-c3" },
      { cmd: "monitor", port: SERIAL_PORT, baud: 9600 },
      { cmd: "stop" },
    ]);
  });

  test("streams JSON", async () => {
    const cwd = await createProject("arduino-nano");
    const controller = new AbortController();
    const { signal } = controller;
    const { output, exited, until } = start(["monitor", "--port", "/dev/ttyUSB0", "--json"], {
      cwd,
      signal,
      flasherOptions: fakeFlasher(cwd),
    });
    await until("back");
    controller.abort();
    expect(await exited).toBe(0);
    expect(output.stderr).toBe("");
    expect(new Set(typesOf(output.stdout))).toEqual(new Set(["serial_state", "serial_data"]));
  });

  test("lists the ports to choose from", async () => {
    const cwd = await createProject("esp32-c3");
    const other = "/dev/cu.usbmodem102";
    const flasherOptions = fakeFlasher(cwd, { FAKE_FLASHER_EXTRA_PORT: other });
    const { code, stdout, stderr } = await run(["monitor"], { cwd, flasherOptions });
    expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
    expect(stderr.trimEnd().split("\n")).toEqual([
      `error: ESP32-C3-DevKitM-1 could be on ${SERIAL_PORT}, ${other}`,
      `  ${SERIAL_PORT}  Espressif USB JTAG/serial debug unit`,
      `  ${other}  Espressif USB JTAG/serial debug unit`,
    ]);
    const json = await run(["monitor", "--json"], { cwd, flasherOptions });
    expect(records(json.stdout)).toMatchObject([
      {
        type: "error",
        code: "PORT_AMBIGUOUS",
        candidates: [{ port: SERIAL_PORT }, { port: other }],
      },
    ]);
  });
});

describe("dev", () => {
  test("reports a project without src/", async () => {
    const cwd = await createProject("arduino-nano");
    await rm(path.join(cwd, "src"), { recursive: true });
    const text = await run(["dev"], { cwd });
    expect(text).toMatchObject({ code: 1, stdout: "" });
    expect(text.stderr).toStartWith("error: cannot watch the project: ENOENT");
    expect(text.stderr).toContain(path.join(cwd, "src"));
    const json = await run(["dev", "--json"], { cwd });
    expect(json).toMatchObject({ code: 1, stderr: "" });
    expect(records(json.stdout)).toMatchObject([{ type: "error", code: "CONFIG_INVALID" }]);
  });

  testOnNano(
    "runs a cycle per change until the signal",
    async () => {
      const cwd = await createProject("arduino-nano");
      const controller = new AbortController();
      const { signal } = controller;
      const { output, exited, until } = start(["dev", "--port", "/dev/ttyUSB0"], {
        cwd,
        signal,
        flasherOptions: fakeFlasher(cwd),
      });
      await until("cycle 1: watching");
      await until("[00:00:00.002] back");
      await breakSource(cwd);
      await until("cycle 2: watching");
      controller.abort();
      expect(await exited).toBe(0);

      const { stdout, stderr } = output;
      expect(stderr).toBe("");
      const stages = stdout.split("\n").filter((line) => line.startsWith("cycle "));
      expect(stages).toEqual([
        "cycle 1: rebuilding",
        "cycle 1: flashing",
        "cycle 1: monitoring",
        "cycle 1: watching",
        "cycle 2: rebuilding",
        "cycle 2: error",
        "cycle 2: watching",
      ]);
      expect(count(stdout, "MEMORY")).toBe(1);
      expect(count(stdout, "src/main.ts:13:25: error [TS2365]")).toBe(1);
      expect(stdout).toEndWith("disconnected from /dev/ttyUSB0\n");
    },
    60_000,
  );

  testOnNano(
    "streams JSON",
    async () => {
      const cwd = await createProject("arduino-nano");
      const controller = new AbortController();
      const { signal } = controller;
      const runtime = { cwd, signal, flasherOptions: fakeFlasher(cwd) };
      const { output, exited, until } = start(["dev", "--json"], runtime);
      await until("back");
      controller.abort();
      expect(await exited).toBe(0);
      expect(output.stderr).toBe("");
      expect(typesOf(output.stdout)).toContain("dev_cycle");
    },
    60_000,
  );
});

/* ---- doctor ---- */

describe("doctor", () => {
  const nothing = { search: NO_TOOLCHAINS, flasherOptions: NO_FLASHER };

  test("reports every board outside a project", async () => {
    const cwd = await createDir();
    const { code, stdout, stderr } = await run(["doctor"], { cwd, ...nothing });
    expect({ code, stderr }).toEqual({ code: 1, stderr: "" });
    for (const board of BOARD_IDS) expect(stdout).toMatch(new RegExp(`^${board} +needs `, "mu"));
    expect(stdout).toMatch(/^avr-gcc +\S+ +missing$/mu);
    expect(stdout).toContain("Flasher: missing, no executable flasher at /nonexistent/");

    const json = await run(["doctor", "--json"], { cwd, ...nothing });
    expect(json).toMatchObject({ code: 1, stderr: "" });
    expect(records(json.stdout)).toMatchObject([
      {
        type: "doctor_report",
        report: { ok: false, boards: BOARD_IDS.map((board) => ({ board })) },
      },
    ]);
  });

  test("reports the configured or the given board only", async () => {
    const cwd = await createProject("arduino-nano");
    const configured = await run(["doctor"], { cwd, ...nothing });
    expect(configured.stdout).toContain("arduino-nano  needs avr-gcc, avr-libc\n");
    expect(configured.stdout).not.toContain("pico");
    const given = await run(["doctor", "--board", "pico"], { cwd: await createDir(), ...nothing });
    expect(given.stdout).toContain("pico   needs arm-none-eabi-gcc, pico-sdk\n");
    expect(given.stdout).not.toContain("avr");
  });

  testOnNano("succeeds when everything is there", async () => {
    const cwd = await createProject("arduino-nano");
    const { code, stdout } = await run(["doctor"], { cwd, flasherOptions: fakeFlasher(cwd) });
    expect(code).toBe(0);
    expect(stdout).toContain("arduino-nano  ready\n");
    expect(stdout).toContain(`Flasher: ${process.execPath}\n`);
  });

  test("does not fall back on an invalid config, or to install for every board", async () => {
    const cwd = await createDir();
    const install = await run(["doctor", "--install"], { cwd, ...nothing });
    expect(install).toMatchObject({ code: 1, stdout: "" });
    expect(install.stderr).toStartWith("error: no panio.config.ts");
    await Bun.write(path.join(cwd, "panio.config.json"), "{}");
    const invalid = await run(["doctor"], { cwd, ...nothing });
    expect(invalid).toMatchObject({ code: 1, stdout: "" });
    expect(invalid.stderr).toContain(`"board" is undefined`);
  });

  test("reports a failed download", async () => {
    const cwd = await createDir();
    const search = { ...NO_TOOLCHAINS, cacheDir: path.join(cwd, "cache") };
    const offline = async () => new Response(null, { status: 503 });
    const fetching = spyOn(globalThis, "fetch").mockImplementation(
      offline as unknown as typeof fetch,
    );
    const args = ["doctor", "--install", "--board", "arduino-nano"];
    try {
      const text = await run(args, { cwd, search });
      expect(text).toMatchObject({
        code: 1,
        stdout: expect.stringMatching(/^downloading avr-gcc /u),
      });
      expect(text.stderr).toMatch(/^error: \S+ answered 503\n$/u);
      const json = await run([...args, "--json"], { cwd, search });
      expect(json).toMatchObject({ code: 1, stderr: "" });
      expect(records(json.stdout)).toMatchObject([
        { type: "build_event", event: { type: "install_start" } },
        { type: "error", code: "TOOLCHAIN_FAILED" },
      ]);
    } finally {
      fetching.mockRestore();
    }
  });
});

/* ---- The executable ---- */

describe("panio", () => {
  const panio = (cwd: string, ...args: string[]) => {
    const child = Bun.spawnSync([process.execPath, CLI, ...args], { cwd });
    const { exitCode: code, stdout, stderr } = child;
    return { code, stdout: stdout.toString(), stderr: stderr.toString() };
  };

  test("runs as a process", async () => {
    const cwd = await createDir();
    expect(panio(cwd, "--help")).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("Usage: panio"),
      stderr: "",
    });
    expect(panio(cwd, "boards").stdout.trimEnd().split("\n")).toHaveLength(BOARD_IDS.length + 1);
    expect(panio(cwd, "boards", "uno")).toMatchObject({ code: 2, stdout: "" });
    expect(panio(cwd, "init", "--board", "arduino-nano")).toMatchObject({ code: 0, stderr: "" });
    const checked = panio(cwd, "check", "--json");
    expect(checked).toMatchObject({ code: 0, stderr: "" });
    expect(typesOf(checked.stdout)).toEqual(["diagnostics", "memory_report"]);
  });

  test("interactive init in a terminal selects boards with space and picks a template", async () => {
    const cwd = await createDir();
    let screen = "";
    const decoder = new TextDecoder();
    const waitFor = async (text: string) => {
      while (!screen.includes(text)) await Bun.sleep(5);
    };
    const child = Bun.spawn([process.execPath, CLI, "init"], {
      cwd,
      terminal: {
        data: (_, bytes) => void (screen += decoder.decode(bytes, { stream: true })),
      },
    });
    await waitFor("Project name?");
    child.terminal?.write(".\r");
    await waitFor("Boards?");
    child.terminal?.write("\x1b[B \r");
    await waitFor("Template?");
    child.terminal?.write("\x1b[B\x1b[B\r");
    expect(await child.exited).toBe(0);
    expect(await Bun.file(path.join(cwd, "package.json")).exists()).toBe(true);
    expect(await Bun.file(path.join(cwd, "panio.config.ts")).text()).toContain(
      `targets: ["pico", "${BOARD_IDS[1]}"]`,
    );
    expect(await Bun.file(path.join(cwd, "src/main.ts")).text()).toContain("Button");
    expect(panio(cwd, "check")).toMatchObject({ code: 0, stderr: "" });
  });

  test("Ctrl-C in a terminal stops the monitor and leaves no flasher behind", async () => {
    const cwd = await createProject("esp32-c3");
    const flasher = path.join(cwd, "panio-flasher");
    const pids = path.join(cwd, "pids");
    await Bun.write(
      flasher,
      `#!/bin/sh\necho $$ >> "${pids}"\nexec "${process.execPath}" run "${FAKE_FLASHER}" "$@"\n`,
    );
    await chmod(flasher, 0o755);
    let screen = "";
    const decoder = new TextDecoder();
    const child = Bun.spawn([process.execPath, CLI, "monitor"], {
      cwd,
      env: { ...process.env, ...fakeFlasher(cwd).env, PANIO_FLASHER_BIN: flasher },
      terminal: {
        data: (_, bytes) => void (screen += decoder.decode(bytes, { stream: true })),
      },
    });
    while (!screen.includes("back")) await Bun.sleep(5);
    child.terminal?.write("\x03");
    expect(await child.exited).toBe(0);
    expect(screen).not.toContain("error");
    expect((await sentCommands(cwd)).at(-1)).toEqual({ cmd: "stop" });
    const flashers = (await Bun.file(pids).text()).trimEnd().split("\n").map(Number);
    expect(flashers).toHaveLength(2);
    for (const pid of flashers) expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  });

  test("Ctrl-C ends a command that is waiting for a download", async () => {
    using silent = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: () => undefined },
    });
    const child = Bun.spawn(
      [process.execPath, CLI, "doctor", "--install", "--board", "arduino-nano"],
      {
        cwd: workDir,
        env: {
          HOME: workDir,
          PATH: "",
          PANIO_CACHE_DIR: path.join(workDir, "empty-cache"),
          HTTPS_PROXY: `http://127.0.0.1:${silent.port}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const reader = child.stdout.getReader();
    await reader.read();
    child.kill("SIGINT");
    await child.exited;
    expect(child.signalCode).toBe("SIGINT");
    expect(await new Response(child.stderr).text()).toBe("");
  });
});
