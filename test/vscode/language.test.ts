import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { API } from "tsrs/async";

import { type BoardId, getBoard } from "#boards";
import { checkProject, generateBoardDts } from "#compiler";

import { scriptKindFor } from "../../editors/vscode/src/language/ast.ts";
import { completeAt } from "../../editors/vscode/src/language/completions.ts";
import { hoverAt } from "../../editors/vscode/src/language/hover.ts";
import { diagnoseSource } from "../../editors/vscode/src/language/subset.ts";
import type {
  CompletionCandidate,
  SourceFileApi,
  SourceParser,
} from "../../editors/vscode/src/language/types.ts";
import { PLUGIN_CODES } from "../../editors/vscode/src/shared/plugin-codes.ts";
import { linkPanio } from "../link-panio.ts";

type Files = Readonly<Record<string, string>>;

const CURSOR = "‸";
const TSCONFIG = `{ "extends": "@0xp/panio/tsconfig.base.json" }`;
const HEADER = `import { board } from "@0xp/panio/board";
import { SSD1306, ST7789, Led } from "@0xp/panio/std";
`;

function createApiParser(api: Pick<SourceFileApi, "createSourceFile">): SourceParser {
  return {
    withSourceFile: async (fileName, text, use) => {
      const retained = await api.createSourceFile(fileName, text, {
        scriptKind: scriptKindFor(fileName),
      });
      try {
        return use(retained.sourceFile);
      } finally {
        await retained.dispose();
      }
    },
  };
}

let workDir: string;
let api: API;
let parser: SourceParser;

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-vscode-lang-")));
  api = new API();
  parser = createApiParser(api);
});

afterAll(async () => {
  await api.close();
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

function readDisk(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

async function open(files: Files) {
  const root = await mkdtemp(path.join(workDir, "project-"));
  await linkPanio(root);
  const cursors = new Map<string, number>();
  const texts = new Map<string, string>();
  for (const [name, raw] of Object.entries(files)) {
    const clean = raw.replace(CURSOR, "");
    cursors.set(name, raw.indexOf(CURSOR));
    texts.set(name, clean);
    await Bun.write(path.join(root, name), clean);
  }
  const doc = (name: string) => ({
    fileName: path.join(root, name),
    text: texts.get(name) ?? readDisk(path.join(root, name)) ?? "",
    root,
    readText: readDisk,
  });
  const complete = async (name = "src/main.ts") =>
    (await completeAt(doc(name), cursors.get(name) ?? -1, parser)).toSorted(
      (a, b) =>
        (a.sortText ?? "").localeCompare(b.sortText ?? "") || a.label.localeCompare(b.label),
    );
  const hover = async (name = "src/main.ts") =>
    (await hoverAt(doc(name), cursors.get(name) ?? -1, parser))?.text ?? "";
  const diagnose = async (name = "src/main.ts") =>
    diagnoseSource(root, path.join(root, name), doc(name).text, parser);
  return { root, complete, hover, diagnose };
}

const describeEntry = (entries: readonly CompletionCandidate[], name: string) =>
  entries.find((entry) => entry.label === name)?.description;

/* ---- Completions ---- */

describe("completions", () => {
  test("list the pins a bus signal can use first and say why the others cannot", async () => {
    const source = `${HEADER}new SSD1306(board.i2c0, { sda: board.pins.${CURSOR} });`;
    const { complete } = await open(projectOn("pico", { "src/main.ts": source }));
    const entries = await complete();
    const sda = ["GP0", "GP4", "GP8", "GP12", "GP16", "GP20", "GP28"];

    expect(entries.slice(0, sda.length).map(({ label }) => label)).toEqual(sda);
    expect(entries[0]?.sortText).toStartWith("0_");
    expect(entries.find(({ label }) => label === "GP2")?.sortText).toStartWith("2_");
    expect(describeEntry(entries, "GP2")).toContain("not routable on i2c0");
    expect(describeEntry(entries, "GP4")).toContain("i2c0.sda");
  });

  test("follow aliases of the board, its pins and its buses", async () => {
    const source = `${HEADER}const { pins } = board;
const bus = board.spi1;
new ST7789(bus, { width: 1, height: 1, dc: pins.GP0, mosi: pins.GP11, sck: pins.G${CURSOR} });`;
    const { complete } = await open(projectOn("pico", { "src/main.ts": source }));

    expect((await complete()).slice(0, 3).map(({ label }) => label)).toEqual([
      "GP10",
      "GP14",
      "GP26",
    ]);
  });

  test("show the id and the bus routes of a pin outside of a bus", async () => {
    const source = `${HEADER}new Led(board.pins.${CURSOR});`;
    const pico = await open(projectOn("pico", { "src/main.ts": source }));
    const esp = await open(projectOn("esp32-c3", { "src/main.ts": source }));

    const picoEntries = await pico.complete();
    const espEntries = await esp.complete();
    expect(describeEntry(picoEntries, "GP4")).toBe("4 · i2c0.sda spi0.miso uart1.tx");
    expect(describeEntry(picoEntries, "LED")).toBe("25");
    expect(describeEntry(espEntries, "GPIO3")).toBe("3 · i2c0 spi0 uart0 uart1");
  });

  test("know the signal of a quoted option", async () => {
    const source = `${HEADER}new SSD1306(board.i2c0, { "sda": board.pins.${CURSOR} });`;
    const { complete } = await open(projectOn("pico", { "src/main.ts": source }));
    expect(describeEntry(await complete(), "GP2")).toContain("not routable on i2c0");
  });

  test("survive a file without a finished statement", async () => {
    const { complete } = await open(projectOn("pico", { "src/main.ts": `${CURSOR}import` }));
    expect(await complete()).toEqual([]);
  });

  test("summarize the boards in panio.config.ts and panio.config.json", async () => {
    const config = `import { defineConfig } from "@0xp/panio";
export default defineConfig({ board: "pico", targets: ["${CURSOR}"] });`;
    const { complete } = await open(projectOn("pico", { "panio.config.ts": config }));

    expect(describeEntry(await complete("panio.config.ts"), "pico")).toBe(
      "rp2040 · 264 KB SRAM · 2 MB flash",
    );

    const json = `{ "board": "${CURSOR}" }`;
    const jsonProject = await open(projectOn("pico", { "panio.config.json": json }));
    expect(describeEntry(await jsonProject.complete("panio.config.json"), "pico")).toBe(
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

  test("pins with limited pads or a fixed role say so", async () => {
    const button = await hoverOn("m5stickc-plus2", `new Led(board.pins.BTN_A${CURSOR});`);
    expect(button).toContain("input-only, no internal pull");
    expect(button).not.toContain("power hold");

    const hold = await hoverOn("m5stickc-plus2", `new Led(board.pins.GPIO4${CURSOR});`);
    expect(hold).toContain("Reserved for battery power hold");
    expect(hold).not.toContain("input-only");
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

  test("spaces and comments before a pin return no hover card", async () => {
    const files = {
      "src/space.ts": `${HEADER}new Led(board.pins. ${CURSOR} LED);`,
      "src/comment.ts": `${HEADER}new Led(board.pins./* ${CURSOR} */LED);`,
    };
    const { hover } = await open(projectOn("pico", files));
    expect(await hover("src/space.ts")).toBe("");
    expect(await hover("src/comment.ts")).toBe("");
  });

  test("a board id in panio.config.ts shows the board", async () => {
    const config = configFor("esp32-s3").replace("esp32-", `esp32${CURSOR}-`);
    const { hover } = await open(projectOn("esp32-s3", { "panio.config.ts": config }));
    const card = await hover("panio.config.ts");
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
    expect(await generated.hover()).toContain("WL_LED");

    const config = `// board: "pico"\n${configFor("esp32-s3")}`.replace(
      "esp32-",
      `esp32${CURSOR}-`,
    );
    const { ".panio/board.d.ts": _, ...files } = projectOn("esp32-s3", {
      "panio.config.ts": config,
    });
    expect(await (await open(files)).hover("panio.config.ts")).toContain("xtensa-lx7");
  });
});

/* ---- Diagnostics ---- */

const UNSUPPORTED_SYNTAX = `import fs, { board } from "@0xp/panio/board";
import * as std from "@0xp/panio/std";
let a: any = 1;
var b = 1;
class C { x = this; }
const D = class {};
declare enum Declared { A = 1 }
enum Merged { A = 1 }
enum Merged { B = 2 }
const re = /x/u;
const big = 1n;
const tag = String.raw\`x\`;
function f(o: { x?: number }) {
  try { throw 1; } catch {}
  delete o.x;
  for (const k in o) {}
  with (o) {}
  const run = eval;
  eval("1");
  new Function("1");
  const { Map: size } = { Map: 1 };
  new Array(3);
  new Array<number>(3).fill(0);
  (new Array<number>(3)).fill(0);
  const s = new String("a");
  const n = new Number(1);
  const ok = new Boolean(true);
  const plain = [String(1), Number("1"), Boolean(0)];
  return [new Map(), new Set(), new WeakMap(), new WeakSet(), s, n, ok, plain];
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
    const findings = await diagnose();
    const found = findings.map(({ line, start, message }) => `${line + 1}:${start + 1} ${message}`);

    expect(found.toSorted()).toEqual(expected.toSorted());
    const codes = new Set(findings.map(({ code }) => code));
    expect([...codes].toSorted()).toEqual(Object.values(PLUGIN_CODES).toSorted());
  });

  test("leave names the file declares itself alone", async () => {
    const source = `import { Map } from "./map.ts";
function Function(): number { return 1; }
export const values = [new Map(), Function()];`;
    const map = "export const Map = Bytes;";
    const project = projectOn("pico", { "src/main.ts": source, "src/map.ts": map });
    expect(await (await open(project)).diagnose()).toEqual([]);
  });

  test("cover only the sources in src/", async () => {
    const outside = projectOn("pico", { "src/types.d.ts": "declare const x: any;" });
    const { diagnose } = await open(outside);
    expect(await diagnose("panio.config.ts")).toEqual([]);
    expect(await diagnose(".panio/board.d.ts")).toEqual([]);
    expect(await diagnose("src/types.d.ts")).toEqual([]);
  });
});
