import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import ts from "ts5";

import { type BoardId, getBoard } from "#boards";
import { checkProject, generateBoardDts } from "#compiler";

import init from "../../editors/vscode/src/ts-plugin/index.ts";
import { linkPanio } from "../link-panio.ts";

type Files = Readonly<Record<string, string>>;

const CURSOR = "‸";
const TSCONFIG = `{ "extends": "@0xp/panio/tsconfig.base.json" }`;
const HEADER = `import { board } from "@0xp/panio/board";
import { SSD1306, ST7789, Led } from "@0xp/panio/std";
`;

let workDir: string;

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-ts-plugin-")));
});

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

/* ---- Helpers ---- */

function configFor(board: BoardId): string {
  return `import { defineConfig } from "@0xp/panio";
export default defineConfig({ board: "${board}" });
`;
}

function projectOn(board: BoardId, files: Files = {}): Files {
  return {
    "tsconfig.json": TSCONFIG,
    "panio.config.ts": configFor(board),
    ".panio/board.d.ts": generateBoardDts(getBoard(board)),
    ...files,
  };
}

function languageServiceHost(root: string): ts.LanguageServiceHost {
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(root, "tsconfig.json"),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined },
  );
  const { fileExists, readFile, readDirectory, directoryExists, getDirectories } = ts.sys;
  return {
    fileExists,
    readFile,
    readDirectory,
    directoryExists,
    getDirectories,
    getCompilationSettings: () => config?.options ?? {},
    getScriptFileNames: () => config?.fileNames ?? [],
    getScriptVersion: () => "1",
    getScriptSnapshot: (file) => {
      const text = ts.sys.readFile(file);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => root,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
  };
}

/** What `tsserver` hands to a plugin, around a real language service. */
async function open(files: Files, config: object = {}) {
  const root = await mkdtemp(path.join(workDir, "project-"));
  await linkPanio(root);
  const cursors = new Map<string, number>();
  for (const [name, text] of Object.entries(files)) {
    cursors.set(name, text.indexOf(CURSOR));
    await Bun.write(path.join(root, name), text.replace(CURSOR, ""));
  }
  const languageService = ts.createLanguageService(languageServiceHost(root));
  const project = { getCurrentDirectory: () => root, refreshDiagnostics: () => undefined };
  const info = { config, languageService, project, serverHost: ts.sys };
  const plugin = init({ typescript: ts });
  const service = plugin.create(info as unknown as ts.server.PluginCreateInfo);

  const at = (name: string) => [path.join(root, name), cursors.get(name) ?? -1] as const;
  const complete = (name = "src/main.ts") =>
    (service.getCompletionsAtPosition(...at(name), {})?.entries ?? []).toSorted(
      (a, b) => a.sortText.localeCompare(b.sortText) || a.name.localeCompare(b.name),
    );
  const hover = (name = "src/main.ts") =>
    ts.displayPartsToString(service.getQuickInfoAtPosition(...at(name))?.documentation);
  const diagnose = (name = "src/main.ts") => {
    const file = path.join(root, name);
    return service.getSemanticDiagnostics(file).filter(({ source }) => source === "panio");
  };
  return { root, plugin, languageService, service, at, complete, hover, diagnose };
}

type Entries = readonly ts.CompletionEntry[];

const describeEntry = (entries: Entries, name: string) =>
  entries.find((entry) => entry.name === name)?.labelDetails?.description;

/* ---- Completions ---- */

describe("completions", () => {
  test("list the pins a bus signal can use first and say why the others cannot", async () => {
    const source = `${HEADER}new SSD1306(board.i2c0, { sda: board.pins.${CURSOR} });`;
    const { complete } = await open(projectOn("pico", { "src/main.ts": source }));
    const entries = complete();
    const sda = ["GP0", "GP4", "GP8", "GP12", "GP16", "GP20", "GP28"];

    expect(entries.slice(0, sda.length).map(({ name }) => name)).toEqual(sda);
    expect(entries[0]?.sortText).toStartWith("0_");
    expect(entries.find(({ name }) => name === "GP2")?.sortText).toStartWith("2_");
    expect(describeEntry(entries, "GP2")).toContain("not routable on i2c0");
    expect(describeEntry(entries, "GP4")).toContain("i2c0.sda");
  });

  test("follow aliases of the board, its pins and its buses", async () => {
    const source = `${HEADER}const { pins } = board;
const bus = board.spi1;
new ST7789(bus, { width: 1, height: 1, dc: pins.GP0, mosi: pins.GP11, sck: pins.G${CURSOR} });`;
    const { complete } = await open(projectOn("pico", { "src/main.ts": source }));

    expect(
      complete()
        .slice(0, 3)
        .map(({ name }) => name),
    ).toEqual(["GP10", "GP14", "GP26"]);
  });

  test("show the id and the bus routes of a pin outside of a bus", async () => {
    const source = `${HEADER}new Led(board.pins.${CURSOR});`;
    const pico = await open(projectOn("pico", { "src/main.ts": source }));
    const esp = await open(projectOn("esp32-c3", { "src/main.ts": source }));

    expect(describeEntry(pico.complete(), "GP4")).toBe("4 · i2c0.sda spi0.miso uart1.tx");
    expect(describeEntry(pico.complete(), "LED")).toBe("25");
    expect(describeEntry(esp.complete(), "GPIO3")).toBe("3 · i2c0 spi0 uart0 uart1");
  });

  test("know the signal of a quoted option", async () => {
    const source = `${HEADER}new SSD1306(board.i2c0, { "sda": board.pins.${CURSOR} });`;
    const { complete } = await open(projectOn("pico", { "src/main.ts": source }));
    expect(describeEntry(complete(), "GP2")).toContain("not routable on i2c0");
  });

  test("survive a file without a finished statement", async () => {
    const { complete } = await open(projectOn("pico", { "src/main.ts": `${CURSOR}import` }));
    expect(describeEntry(complete(), "import")).toBeUndefined();
  });

  test("summarize the boards in panio.config.ts", async () => {
    const config = `import { defineConfig } from "@0xp/panio";
export default defineConfig({ board: "pico", targets: ["${CURSOR}"] });`;
    const { complete } = await open(projectOn("pico", { "panio.config.ts": config }));

    expect(describeEntry(complete("panio.config.ts"), "pico")).toBe(
      "rp2040 · 264 KB SRAM · 2 MB flash",
    );
  });
});

/* ---- Hover ---- */

describe("hover", () => {
  async function hoverOn(board: BoardId, code: string): Promise<string> {
    const { hover } = await open(projectOn(board, { "src/main.ts": `${HEADER}${code}` }));
    return hover();
  }

  test("a pin shows its id, alias, capabilities and routes", async () => {
    const led = await hoverOn("pico", `new Led(board.pins.L${CURSOR}ED);`);
    expect(led).toContain("GP25");
    expect(led).toContain("pin 25");
    expect(led).toContain("gpio, pwm, led");

    const pin = await hoverOn("arduino-micro", `new Led(board.pins.D${CURSOR}4);`);
    expect(pin).toContain("A6");
    expect(await hoverOn("pico", `new Led(board.pins.GP${CURSOR}4);`)).toContain("i2c0.sda");
  });

  test("the LED of a wireless Pico is marked as a pin of the radio chip", async () => {
    expect(await hoverOn("picow", `new Led(board.pins.LED${CURSOR});`)).toContain("CYW43");
    expect(await hoverOn("picow", `new Led(board.pins.GP1${CURSOR});`)).not.toContain("CYW43");
  });

  test("a bus lists the pins of each signal", async () => {
    const bus = await hoverOn("pico", `const bus = board.i2c${CURSOR}1;`);
    expect(bus).toContain("| sda | GP2 GP6 GP10 GP14 GP18 GP22 GP26 |");
    expect(bus).toContain("| scl | GP3 GP7 GP11 GP15 GP19 GP27 |");
  });

  test("sized types and units show their C type and range", async () => {
    const u8 = `import type { u8 } from "@0xp/panio/hal"; let x: u${CURSOR}8 = 1;`;
    expect(await hoverOn("pico", u8)).toContain("uint8_t");
    expect(await hoverOn("pico", u8)).toContain("0 to 255");
    const ms = `import { ms } from "@0xp/panio/std/core"; const x = m${CURSOR}s(1);`;
    expect(await hoverOn("pico", ms)).toContain("uint32_t");
    expect(await hoverOn("pico", `const u8 = 1; const y = u${CURSOR}8;`)).toBe("");
  });

  test("spaces and comments before a pin preserve TypeScript's quick info", async () => {
    const files = {
      "src/space.ts": `${HEADER}new Led(board.pins. ${CURSOR} LED);`,
      "src/comment.ts": `${HEADER}new Led(board.pins./* ${CURSOR} */LED);`,
    };
    const { at, languageService, service } = await open(projectOn("pico", files));
    for (const name of Object.keys(files)) {
      const original = languageService.getQuickInfoAtPosition(...at(name));
      expect(service.getQuickInfoAtPosition(...at(name))).toStrictEqual(original);
    }
  });

  test("a board id in panio.config.ts shows the board", async () => {
    const config = configFor("esp32-s3").replace("esp32-", `esp32${CURSOR}-`);
    const { hover } = await open(projectOn("esp32-s3", { "panio.config.ts": config }));
    const card = hover("panio.config.ts");
    for (const fact of [
      "ESP32-S3-DevKitC-1",
      "esp32s3",
      "xtensa-lx7",
      "2 cores",
      "240 MHz",
      "512 KB SRAM",
      "8 MB flash",
      "wifi, ble",
      "espflash",
    ]) {
      expect(card).toContain(fact);
    }
  });

  test("the generated board wins over panio.config, which is used without one", async () => {
    const source = { "src/main.ts": `${HEADER}new Led(board.pins.LED${CURSOR});` };
    const generated = await open(projectOn("picow", source));
    await Bun.write(path.join(generated.root, "panio.config.ts"), configFor("pico"));
    expect(generated.hover()).toContain("WL_LED");

    const config = `// board: "pico"\n${configFor("esp32-s3")}`.replace(
      "esp32-",
      `esp32${CURSOR}-`,
    );
    const { ".panio/board.d.ts": _, ...files } = projectOn("esp32-s3", {
      "panio.config.ts": config,
    });
    expect((await open(files)).hover("panio.config.ts")).toContain("xtensa-lx7");
  });
});

/* ---- Diagnostics ---- */

const UNSUPPORTED_SYNTAX = `import fs, { board } from "@0xp/panio/board";
import * as std from "@0xp/panio/std";
let a: any = 1;
var b = 1;
class C { x = this; }
const D = class {};
enum E { A }
const re = /x/u;
const big = 1n;
const tag = String.raw\`x\`;
function f(o: { x?: number }) {
  try { throw 1; } catch {}
  delete o.x;
  for (const k in o) {}
  outer: for (;;) { break outer; }
  with (o) {}
  const run = eval;
  eval("1");
  new Function("1");
  const { Map: size } = { Map: 1 };
  new Array(3);
  new Array<number>(3).fill(0);
  (new Array<number>(3)).fill(0);
  return [new Map(), new Set(), new WeakMap(), new WeakSet()];
}
function* g() { yield 1; }
export default f;
`;
const SUBSET_CODES = [
  "ANY_TYPE",
  "EXCEPTION",
  "DYNAMIC_DELETE",
  "UNSUPPORTED",
  "DYNAMIC_CODE",
  "DYNAMIC_ALLOC",
];

describe("diagnostics", () => {
  test("agree with panio check on place, code and message", async () => {
    const { root, diagnose } = await open(projectOn("pico", { "src/main.ts": UNSUPPORTED_SYNTAX }));
    const checked = await checkProject({
      board: getBoard("pico"),
      entry: "src/main.ts",
      projectRoot: root,
    });
    const expected = checked.diagnostics
      .filter(({ code }) => SUBSET_CODES.includes(code))
      .map(({ line, col, code, message }) => `${line}:${col} [${code}] ${message}`);
    const found = diagnose().map(({ file, start = 0, messageText }) => {
      const { line, character } = file!.getLineAndCharacterOfPosition(start);
      return `${line + 1}:${character + 1} ${ts.flattenDiagnosticMessageText(messageText, "\n")}`;
    });

    expect(found.toSorted()).toEqual(expected.toSorted());
    const codes = new Set(diagnose().map(({ code }) => code));
    expect([...codes].toSorted()).toEqual(Array.from({ length: 19 }, (_, i) => 90_001 + i));
  });

  test("leave names the file declares itself alone", async () => {
    const source = `import { Map } from "./map.ts";
function Function(): number { return 1; }
export const values = [new Map(), Function()];`;
    const map = "export const Map = Bytes;";
    const project = projectOn("pico", { "src/main.ts": source, "src/map.ts": map });
    expect((await open(project)).diagnose()).toEqual([]);
  });

  test("cover only the sources in src/", async () => {
    const outside = projectOn("pico", { "src/types.d.ts": "declare const x: any;" });
    const { diagnose } = await open(outside);
    expect(diagnose("panio.config.ts")).toEqual([]);
    expect(diagnose(".panio/board.d.ts")).toEqual([]);
    expect(diagnose("src/types.d.ts")).toEqual([]);
  });

  test("can be turned off before and while the project is open", async () => {
    const project = projectOn("pico", { "src/main.ts": "var a = 1;" });
    const { plugin, diagnose } = await open(project, { diagnostics: false });
    expect(diagnose()).toEqual([]);
    plugin.onConfigurationChanged?.({ diagnostics: true });
    expect(diagnose()).toHaveLength(1);
    plugin.onConfigurationChanged?.({ diagnostics: false });
    expect(diagnose()).toEqual([]);
  });
});

test("a project without Panio keeps its own language service", async () => {
  const { languageService, service } = await open({
    "tsconfig.json": "{}",
    "src/main.ts": "var a: any;",
  });
  expect(service).toBe(languageService);
});
