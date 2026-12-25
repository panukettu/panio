import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFile, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { BOARD_IDS, type BoardId, getBoard } from "@panio/boards";
import {
  type BuildEvent,
  type BuildResult,
  type Bytes,
  type Esp32BoardId,
  type SearchPaths,
  boardFlags,
  buildFirmware,
  buildPartitionTable,
  doctor,
  elfToEspImage,
  elfToIntelHex,
  elfToUf2,
  packEsp32MergedImage,
  parseElf32,
} from "@panio/builder";

const ROOT = path.join(import.meta.dir, "../..");
const MOCK_HAL = path.join(ROOT, "test/runtime/mock_hal.c");
const ESP32_BOARDS: Esp32BoardId[] = ["esp32-c3", "esp32-s3", "esp32-c6", "esp32-c5"];

let workDir: string;
const savedCacheDir = process.env["PANIO_CACHE_DIR"];

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "panio-builder-"));
  process.env["PANIO_CACHE_DIR"] = path.join(workDir, "cache");
});

afterAll(async () => {
  if (savedCacheDir === undefined) delete process.env["PANIO_CACHE_DIR"];
  else process.env["PANIO_CACHE_DIR"] = savedCacheDir;
  await rm(workDir, { recursive: true });
});

/* ---- Host builds: real compiler, real archive, real link ---- */

function hostApp(version: string, runMs: number): string {
  return `#include <stdio.h>
#include "mock_hal.h"

static panio_rt_t rt;
static void on_tick(void *ticks) { ++*(int *)ticks; }

int main(void) {
  int ticks = 0;
  mock_reset(0);
  panio_rt_init(&rt);
  panio_rt_every(&rt, 100, on_tick, &ticks);
  mock_run_for(&rt, ${runMs});
  printf("${version} ticks=%d\\n", ticks);
  return 0;
}
`;
}

interface HostRun {
  result: BuildResult;
  events: BuildEvent[];
  output: string;
}

async function buildAndRun(source: string): Promise<HostRun> {
  const appSource = path.join(workDir, "app.c");
  await Bun.write(appSource, source);
  const events: BuildEvent[] = [];
  const result = await buildFirmware({
    board: "pico",
    target: "host",
    appSource,
    outDir: path.join(workDir, "out"),
    runtimeDir: path.join(workDir, "runtime"),
    halSources: [MOCK_HAL],
    onEvent: (event) => events.push(event),
  });
  const { stdout } = Bun.spawnSync([result.elfPath], { timeout: 5000 });
  return { result, events, output: stdout.toString() };
}

function compiledFiles(events: BuildEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === "compile_start" ? [path.basename(event.file)] : [],
  );
}

test("host build caches the HAL archive and rebuilds only app.c", async () => {
  await cp(path.join(ROOT, "runtime"), path.join(workDir, "runtime"), { recursive: true });

  const cold = await buildAndRun(hostApp("v1", 1000));
  expect(cold.output).toBe("v1 ticks=10\n");
  expect(cold.result.halCacheHit).toBe(false);
  expect(cold.result.artifactFormat).toBe("executable");
  expect(path.dirname(cold.result.halArchive)).toBe(path.join(workDir, "cache", "hal"));
  expect(path.basename(cold.result.halArchive)).toMatch(/^libpanio_hal_pico_[0-9a-f]{12}\.a$/);
  expect(await Bun.file(cold.result.halArchive).exists()).toBe(true);
  expect(compiledFiles(cold.events).toSorted()).toEqual(["app.c", "mock_hal.c", "panio_rt.c"]);

  const warm = await buildAndRun(hostApp("v2", 2000));
  expect(warm.output).toBe("v2 ticks=20\n");
  expect(warm.result.halCacheHit).toBe(true);
  expect(warm.result.halArchive).toBe(cold.result.halArchive);
  expect(warm.result.durationMs).toBeLessThan(1500);
  expect(warm.events.map(({ type }) => type).toSorted()).toEqual([
    "artifact_ready",
    "compile_start",
    "hal_cache_hit",
    "link_start",
  ]);
  console.log(
    `host cold ${cold.result.durationMs.toFixed(0)} ms, warm ${warm.result.durationMs.toFixed(0)} ms`,
  );

  await appendFile(path.join(workDir, "runtime/rt/panio_rt.h"), "\n/* touched */\n");
  const touched = await buildAndRun(hostApp("v3", 300));
  expect(touched.output).toBe("v3 ticks=3\n");
  expect(touched.result.halCacheHit).toBe(false);
  expect(touched.result.halArchive).not.toBe(cold.result.halArchive);
}, 30_000);

test("a compile error rejects with the compiler's message", async () => {
  const appSource = path.join(workDir, "broken.c");
  await Bun.write(appSource, "int main(void) { return undeclared_name; }\n");
  const build = buildFirmware({
    board: "pico",
    target: "host",
    appSource,
    outDir: path.join(workDir, "broken"),
    halSources: [MOCK_HAL],
  });
  expect(build).rejects.toThrow("undeclared_name");
});

/* ---- Firmware builds, for the toolchains this machine has ---- */

function firmwareApp(led: number): string {
  return `#include "panio_rt.h"

static panio_rt_t rt;
static bool led_on;

static void on_tick(void *ctx) {
  (void)ctx;
  led_on = !led_on;
  panio_hal_gpio_write(${led}, led_on);
}

static void on_button(const panio_isr_event_t *event, void *ctx) {
  (void)ctx;
  if (event->arg0 == 0) PANIO_LOG_LIT("pressed");
}

int main(void) {
  panio_hal_init();
  panio_rt_init(&rt);
  panio_hal_gpio_configure(${led}, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_configure(2, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  panio_hal_gpio_watch_edge(2, PANIO_GPIO_EDGE_BOTH);
  panio_rt_every(&rt, 500, on_tick, NULL);
  panio_rt_on_event(&rt, PANIO_EVENT_GPIO_EDGE, 2, on_button, NULL);
  panio_rt_run(&rt);
}
`;
}

const readiness = await doctor();
const readyBoards = readiness.boards.filter(({ ready }) => ready).map(({ board }) => board);
const FORMATS = { avr: "hex", rp2: "uf2", esp32: "bin" } as const;

test.skipIf(readyBoards.length === 0).each(readyBoards)(
  "%s firmware builds, then rebuilds incrementally",
  async (board) => {
    const { pinAliases, hal, flashBytes, sramBytes } = getBoard(board);
    const appSource = path.join(workDir, `${board}.c`);
    await Bun.write(appSource, firmwareApp(pinAliases["LED"] ?? 0));
    const options = { board, appSource, outDir: path.join(workDir, board) };
    const cold = await buildFirmware(options);
    const warm = await buildFirmware(options);
    console.log(
      `${board}: cold ${cold.durationMs.toFixed(0)} ms, warm ${warm.durationMs.toFixed(0)} ms, ` +
        `flash ${warm.flashBytes} B, sram ${warm.sramBytes} B`,
    );
    expect([cold.halCacheHit, warm.halCacheHit]).toEqual([false, true]);
    expect(warm.artifactFormat).toBe(FORMATS[hal]);
    expect(Bun.file(warm.artifactPath).size).toBeGreaterThan(0);
    expect(warm.flashBytes).toBeLessThan(board === "arduino-nano" ? 8192 : flashBytes);
    expect(warm.sramBytes).toBeLessThan(board === "arduino-nano" ? 1024 : sramBytes);
    expect(warm.durationMs).toBeLessThan(1500);
  },
  60_000,
);

/* ---- Math library ---- */

/** Exits with 4; `volatile` keeps the compiler from folding the calls. */
const MATH_APP = `#include <math.h>

static volatile float input = 81.0f;

int main(void) { return (int)fmodf(sqrtf(input), 5.0f); }
`;

async function writeMathApp(name: string) {
  const outDir = path.join(workDir, name);
  const appSource = path.join(outDir, "app.c");
  await Bun.write(appSource, MATH_APP);
  return { appSource, outDir };
}

test("host apps link libm", async () => {
  const app = await writeMathApp("math-host");
  const { elfPath } = await buildFirmware({
    ...app,
    board: "pico",
    target: "host",
    halSources: [MOCK_HAL],
  });
  expect(Bun.spawnSync([elfPath], { timeout: 5000 }).exitCode).toBe(4);
}, 30_000);

test.skipIf(!readyBoards.includes("arduino-nano"))(
  "arduino-nano apps link libm",
  async () => {
    const app = await writeMathApp("math-avr");
    const { artifactPath } = await buildFirmware({ ...app, board: "arduino-nano" });
    expect(await Bun.file(artifactPath).text()).toEndWith(":00000001FF\n");
  },
  60_000,
);

/* ---- ELF fixtures ---- */

interface FixtureSection {
  name: string;
  address: number;
  /** Load address; omitted for .bss. */
  load?: number;
  bytes: number;
  flags: number;
}

const ALLOC = 2;
const WRITE_ALLOC = 3;
const EM_ARM = 40;
const EM_AVR = 83;
const EM_RISCV = 243;

/** Content that differs between sections and between bytes. */
function pattern(name: string, bytes: number): Bytes {
  return Uint8Array.from({ length: bytes }, (_, i) => (i * 7 + name.charCodeAt(1)) & 0xff);
}

function makeElf(machine: number, sections: FixtureSection[]): Bytes {
  const stored = sections.filter(({ load }) => load !== undefined);
  const names = ["", ...sections.map(({ name }) => name), ".shstrtab"];
  const strings = new TextEncoder().encode(`${names.join("\0")}\0`);
  const nameAt = (name: string) => names.slice(0, names.indexOf(name)).join("\0").length + 1;
  const dataAt = 52 + stored.length * 32;
  const stringsAt = dataAt + stored.reduce((sum, { bytes }) => sum + bytes, 0);
  const headersAt = stringsAt + strings.length;
  const file = new Uint8Array(headersAt + names.length * 40);
  const view = new DataView(file.buffer);
  const words = (at: number, values: number[]) =>
    values.forEach((value, i) => view.setUint32(at + i * 4, value, true));

  file.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
  words(16, [2 | (machine << 16), 1, 0x10_00, 52, headersAt, 0]);
  [52, 32, stored.length, 40, names.length, names.length - 1].forEach((value, i) =>
    view.setUint16(40 + i * 2, value, true),
  );
  let offset = dataAt;
  sections.forEach(({ name, address, load, bytes, flags }, i) => {
    const at = headersAt + (i + 1) * 40;
    words(at, [nameAt(name), load === undefined ? 8 : 1, flags, address, offset, bytes]);
    if (load === undefined) return;
    words(52 + stored.findIndex((s) => s.name === name) * 32, [
      1,
      offset,
      address,
      load,
      bytes,
      bytes,
    ]);
    file.set(pattern(name, bytes), offset);
    offset += bytes;
  });
  words(headersAt + (names.length - 1) * 40, [
    nameAt(".shstrtab"),
    3,
    0,
    0,
    stringsAt,
    strings.length,
  ]);
  file.set(strings, stringsAt);
  return file;
}

const RP2_FIRMWARE = makeElf(EM_ARM, [
  { name: ".text", address: 0x1000_0000, load: 0x1000_0000, bytes: 300, flags: ALLOC },
  { name: ".data", address: 0x2000_0000, load: 0x1000_012c, bytes: 40, flags: WRITE_ALLOC },
  { name: ".bss", address: 0x2000_0028, bytes: 64, flags: WRITE_ALLOC },
]);

describe("ELF32", () => {
  test("segments use the load address, sizes count .data in both memories", () => {
    const elf = parseElf32(RP2_FIRMWARE);
    expect(elf.segments).toEqual([
      { address: 0x1000_0000, data: pattern(".text", 300) },
      { address: 0x1000_012c, data: pattern(".data", 40) },
    ]);
    expect(elf.flashBytes).toBe(300 + 40);
    expect(elf.sramBytes).toBe(40 + 64);
    expect(elf.sections).toEqual([
      { name: ".text", address: 0x1000_0000, bytes: 300, inFlash: true, inSram: false },
      { name: ".data", address: 0x2000_0000, bytes: 40, inFlash: true, inSram: true },
      { name: ".bss", address: 0x2000_0028, bytes: 64, inFlash: false, inSram: true },
    ]);
  });

  test("rejects files that are not 32-bit ELF", () => {
    expect(() => parseElf32(new Uint8Array(64))).toThrow("not a 32-bit little-endian ELF");
  });
});

test.each([
  ["rp2040", 0xe48b_ff56],
  ["rp2350-arm-s", 0xe48b_ff59],
] as const)("UF2 for %s", (family, familyId) => {
  const uf2 = elfToUf2(parseElf32(RP2_FIRMWARE), family);
  const view = new DataView(uf2.buffer);
  expect(uf2.byteLength).toBe(2 * 512);
  for (const block of [0, 1]) {
    const words = Array.from({ length: 8 }, (_, i) => view.getUint32(block * 512 + i * 4, true));
    const target = 0x1000_0000 + block * 256;
    expect(words).toEqual([0x0a32_4655, 0x9e5d_5157, 0x2000, target, 256, block, 2, familyId]);
    expect(view.getUint32(block * 512 + 508, true)).toBe(0x0ab1_6f30);
  }
  const flash = Buffer.concat([uf2.subarray(32, 288), uf2.subarray(544, 800)]);
  const expected = Buffer.alloc(512);
  expected.set(pattern(".text", 300));
  expected.set(pattern(".data", 40), 300);
  expect(flash).toEqual(expected);
});

test("Intel HEX records carry valid checksums and reproduce flash across 64 KB", () => {
  const elf = makeElf(EM_AVR, [
    { name: ".text", address: 0xfff8, load: 0xfff8, bytes: 50, flags: ALLOC },
    { name: ".data", address: 0x80_0100, load: 0x1_002a, bytes: 6, flags: WRITE_ALLOC },
    { name: ".eeprom", address: 0x81_0000, load: 0x81_0000, bytes: 4, flags: WRITE_ALLOC },
  ]);
  const lines = elfToIntelHex(parseElf32(elf)).trimEnd().split("\n");
  expect(lines.at(-1)).toBe(":00000001FF");

  const flash = new Map<number, number>();
  let base = 0;
  for (const line of lines) {
    const record = Buffer.from(line.slice(1), "hex");
    const [length = 0, , , type] = record;
    expect(line).toMatch(/^:[0-9A-F]+$/);
    expect(record).toHaveLength(length + 5);
    expect(record.reduce((sum, byte) => sum + byte, 0) & 0xff).toBe(0);
    if (type === 4) base = record.readUInt16BE(4) * 0x1_0000;
    if (type !== 0) continue;
    record.subarray(4, -1).forEach((byte, i) => flash.set(base + record.readUInt16BE(1) + i, byte));
  }
  expect([...flash.keys()]).toEqual(Array.from({ length: 56 }, (_, i) => 0xfff8 + i));
  expect([...flash.values()]).toEqual([...pattern(".text", 50), ...pattern(".data", 6)]);
});

/* ---- ESP32 images ---- */

describe("ESP32 images", () => {
  test.each([
    ["esp32-c3", 0],
    ["esp32-s3", 0],
    ["esp32-c6", 0],
    ["esp32-c5", 0x2000],
  ] as const)("%s merged image has its bootloader at %i", (board, bootloaderOffset) => {
    const { flashBytes } = getBoard(board);
    const bootloader = pattern("bootloader", 5000);
    const partitionTable = buildPartitionTable(flashBytes);
    const application = pattern("application", 3000);
    const merged = packEsp32MergedImage({ board, bootloader, partitionTable, application });

    const expected = Buffer.alloc(0x1_0000 + 3000, 0xff);
    expected.set(bootloader, bootloaderOffset);
    expected.set(partitionTable, 0x8000);
    expected.set(application, 0x1_0000);
    expect(Buffer.from(merged).equals(expected)).toBe(true);
    expect(partitionTable.subarray(0, 2)).toEqual(Uint8Array.of(0xaa, 0x50));
  });

  test("a bootloader that reaches the partition table is rejected", () => {
    const input = { partitionTable: new Uint8Array(), application: new Uint8Array() };
    const bootloader = new Uint8Array(0x7000);
    expect(() => packEsp32MergedImage({ board: "esp32-c5", bootloader, ...input })).toThrow(
      "overlaps the partition table",
    );
  });

  test.each(ESP32_BOARDS)("%s application image maps flash segments in place", (board) => {
    const elf = makeElf(EM_RISCV, [
      {
        name: ".dram0.data",
        address: 0x4080_0000,
        load: 0x4080_0000,
        bytes: 1002,
        flags: WRITE_ALLOC,
      },
      { name: ".flash.text", address: 0x4200_0020, load: 0x4200_0020, bytes: 5000, flags: ALLOC },
      { name: ".flash.appdesc", address: 0x4201_0020, load: 0x4201_0020, bytes: 256, flags: ALLOC },
    ]);
    const flashBytes = getBoard(board).flashBytes;
    const image = Buffer.from(elfToEspImage(parseElf32(elf), { board, flashBytes }));
    const chipIds = { "esp32-c3": 5, "esp32-s3": 9, "esp32-c6": 13, "esp32-c5": 23 };
    expect(image[0]).toBe(0xe9);
    expect(image.readUInt16LE(12)).toBe(chipIds[board]);

    const loaded = new Map<number, Buffer>();
    let offset = 24;
    let checksum = 0xef;
    for (let i = 0; i < (image[1] ?? 0); i += 1) {
      const address = image.readUInt32LE(offset);
      const data = image.subarray(offset + 8, offset + 8 + image.readUInt32LE(offset + 4));
      if (address >= 0x4200_0000) expect((offset + 8) % 0x1_0000).toBe(address % 0x1_0000);
      if (address !== 0) loaded.set(address, data);
      for (const byte of data) checksum ^= byte;
      offset += 8 + data.byteLength;
    }
    expect([...loaded.keys()].find((address) => address >= 0x4200_0000)).toBe(0x4201_0020);
    expect(loaded.get(0x4200_0020)?.subarray(0, 5000)).toEqual(
      Buffer.from(pattern(".flash.text", 5000)),
    );
    expect(image.at(-33)).toBe(checksum);
    expect(image.subarray(-32)).toEqual(
      createHash("sha256").update(image.subarray(0, -32)).digest(),
    );
  });
});

/* ---- Flags & doctor ---- */

const SMALL_EXECUTOR = [
  "-DPANIO_MAX_TASKS=8",
  "-DPANIO_MAX_WATCHERS=8",
  "-DPANIO_MAX_EVENTS=8",
  "-DPANIO_MAX_TIMERS=4",
  "-DPANIO_ISR_RING_CAP=16",
];
const LARGE_EXECUTOR = [
  "-DPANIO_MAX_TASKS=16",
  "-DPANIO_MAX_WATCHERS=16",
  "-DPANIO_MAX_EVENTS=16",
  "-DPANIO_MAX_TIMERS=8",
  "-DPANIO_ISR_RING_CAP=32",
];

const BOARD_FLAGS: Record<BoardId, { defines: string[]; cpu: string }> = {
  pico: { defines: ["-DPANIO_CORES=2"], cpu: "-mcpu=cortex-m0plus" },
  picow: { defines: ["-DPANIO_CORES=2", "-DPANIO_BOARD_CYW43=1"], cpu: "-mcpu=cortex-m0plus" },
  pico2: { defines: ["-DPANIO_CORES=2"], cpu: "-mcpu=cortex-m33" },
  pico2w: { defines: ["-DPANIO_CORES=2", "-DPANIO_BOARD_CYW43=1"], cpu: "-mcpu=cortex-m33" },
  "esp32-s3": {
    defines: ["-DPANIO_CORES=2", "-DPANIO_ESP32_RGB_LED_PIN=48"],
    cpu: "-mlongcalls",
  },
  "esp32-c3": {
    defines: ["-DPANIO_CORES=1", "-DPANIO_ESP32_RGB_LED_PIN=8"],
    cpu: "-march=rv32imc_zicsr_zifencei",
  },
  "esp32-c6": {
    defines: ["-DPANIO_CORES=1", "-DPANIO_ESP32_RGB_LED_PIN=8"],
    cpu: "-march=rv32imac_zicsr_zifencei",
  },
  "esp32-c5": {
    defines: ["-DPANIO_CORES=1", "-DPANIO_ESP32_RGB_LED_PIN=27"],
    cpu: "-march=rv32imac_zicsr_zifencei",
  },
  "arduino-nano": {
    defines: ["-DPANIO_CORES=1", "-DF_CPU=16000000UL"],
    cpu: "-mmcu=atmega328p",
  },
  "arduino-micro": {
    defines: ["-DPANIO_CORES=1", "-DF_CPU=16000000UL"],
    cpu: "-mmcu=atmega32u4",
  },
  "arduino-uno-v2": {
    defines: ["-DPANIO_CORES=1", "-DF_CPU=16000000UL"],
    cpu: "-mmcu=atmega4809",
  },
};

test.each(BOARD_IDS)("%s flags", (id) => {
  const board = getBoard(id);
  const flags = boardFlags(board);
  const executor = board.hal === "avr" ? SMALL_EXECUTOR : LARGE_EXECUTOR;
  expect(flags.defines).toEqual([...executor, ...BOARD_FLAGS[id].defines]);
  expect(flags.cpu).toContain(BOARD_FLAGS[id].cpu);
  expect(flags.link.includes("-Wl,-Ttext=0x200")).toBe(id === "arduino-uno-v2");
});

describe("doctor", () => {
  function isolated(cacheDir: string): SearchPaths {
    return { cacheDir: path.join(workDir, cacheDir), path: "", fallbackRoots: [] };
  }

  test("reports every board's missing toolchain and SDK with download URLs", async () => {
    const report = await doctor({ search: isolated("empty") });
    expect(report.ok).toBe(false);
    expect(report.boards.map(({ board }) => board)).toEqual([...BOARD_IDS]);
    for (const { board, ready, missing } of report.boards) {
      const { toolchain, sdk } = getBoard(board);
      expect({ ready, missing }).toEqual({ ready: false, missing: [toolchain, sdk] });
    }
    for (const { installed, downloadUrls } of [...report.toolchains, ...report.sdks]) {
      expect(installed).toBeNull();
      expect(downloadUrls.length).toBeGreaterThan(0);
      for (const url of downloadUrls) expect(url).toStartWith("https://");
    }
  });

  test("an installed toolchain makes exactly its boards ready", async () => {
    const search = isolated("avr-only");
    const root = path.join(search.cacheDir, "toolchains", "avr-gcc-7.3.0-atmel3.6.1-arduino7");
    const files = ["bin/avr-gcc", "bin/avr-gcc-ar", "avr/include/avr/io.h"];
    await Promise.all(files.map(async (file) => Bun.write(path.join(root, file), "")));
    const report = await doctor({ search });
    const ready = report.boards.filter((board) => board.ready).map(({ board }) => board);
    expect(ready.toSorted()).toEqual(["arduino-micro", "arduino-nano", "arduino-uno-v2"]);
    expect(report.sdks.find(({ id }) => id === "avr-libc")?.installed).toEqual({
      root,
      origin: "cache",
    });
    const nano = await doctor({ boards: ["arduino-nano"], search });
    expect(nano.ok).toBe(true);
  });
});
