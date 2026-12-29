import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFile, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { BOARD_IDS, type BoardId, getBoard } from "#boards";
import {
  type BuildEvent,
  type BuildFeatures,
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
} from "#builder";

import { linkBuildPackages } from "../link-panio.ts";

const ROOT = path.join(import.meta.dir, "../..");
const MOCK_HAL = path.join(ROOT, "test/runtime/mock_hal.c");

interface EspImageCase {
  readonly board: Esp32BoardId;
  readonly chipId: number;
  readonly flashHeader: number;
  readonly bootloaderOffset: number;
}

const ESP32_IMAGES: readonly EspImageCase[] = [
  { board: "esp32", chipId: 0, flashHeader: 0x2f, bootloaderOffset: 0x1000 },
  { board: "m5stickc-plus2", chipId: 0, flashHeader: 0x3f, bootloaderOffset: 0x1000 },
  { board: "esp32-c3", chipId: 5, flashHeader: 0x2f, bootloaderOffset: 0 },
  { board: "esp32-c3-supermini", chipId: 5, flashHeader: 0x2f, bootloaderOffset: 0 },
  { board: "esp32-c3-oled", chipId: 5, flashHeader: 0x2f, bootloaderOffset: 0 },
  { board: "esp32-s3", chipId: 9, flashHeader: 0x3f, bootloaderOffset: 0 },
  { board: "xiao-esp32-s3", chipId: 9, flashHeader: 0x3f, bootloaderOffset: 0 },
  { board: "esp32-s3-n16r8", chipId: 9, flashHeader: 0x4f, bootloaderOffset: 0 },
  { board: "esp32-s3-supermini", chipId: 9, flashHeader: 0x2f, bootloaderOffset: 0 },
  { board: "esp32-c6", chipId: 13, flashHeader: 0x20, bootloaderOffset: 0 },
  { board: "esp32-c6-supermini", chipId: 13, flashHeader: 0x20, bootloaderOffset: 0 },
  { board: "esp32-c5", chipId: 23, flashHeader: 0x2f, bootloaderOffset: 0x2000 },
];

let workDir: string;
const savedCacheDir = process.env["PANIO_CACHE_DIR"];

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "panio-builder-"));
  const cache = path.join(workDir, "cache");
  await linkBuildPackages(readiness.cacheDir, cache);
  process.env["PANIO_CACHE_DIR"] = cache;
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

async function expectNoHeap({ halArchive, elfPath }: BuildResult) {
  const archive = Buffer.from(await Bun.file(halArchive).arrayBuffer());
  const executable = Buffer.from(await Bun.file(elfPath).arrayBuffer());
  expect(archive.includes("panio_heap_init")).toBe(true);
  expect(executable.includes("panio_rt_init")).toBe(true);
  expect(executable.includes("panio_heap_")).toBe(false);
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
  expect(compiledFiles(cold.events).toSorted()).toEqual([
    "app.c",
    "mock_hal.c",
    "panio_heap.c",
    "panio_rt.c",
  ]);
  await expectNoHeap(cold.result);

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

function firmwareApp(board: BoardId): string {
  const { pinAliases } = getBoard(board);
  const led = pinAliases["LED"] ?? 0;
  const button = pinAliases["BTN_A"] ?? (led === 2 ? 0 : 2);
  const pull = board === "m5stickc-plus2" ? "PANIO_GPIO_PULL_NONE" : "PANIO_GPIO_PULL_UP";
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
  panio_hal_gpio_configure(${button}, PANIO_GPIO_INPUT, ${pull});
  panio_hal_gpio_watch_edge(${button}, PANIO_GPIO_EDGE_BOTH);
  panio_rt_every(&rt, 500, on_tick, NULL);
  panio_rt_on_event(&rt, PANIO_EVENT_GPIO_EDGE, ${button}, on_button, NULL);
  panio_rt_run(&rt);
}
`;
}

const readiness = await doctor();
const readyBoards = readiness.boards.filter(({ ready }) => ready).map(({ board }) => board);
const FORMATS = { avr: "hex", rp2: "uf2", esp32: "bin" } as const;

function expectFactoryPartition(image: Buffer, flashBytes: number) {
  const factory = 0x8000 + 2 * 32;
  expect(image.readUInt32LE(factory + 4)).toBe(0x1_0000);
  expect(image.readUInt32LE(factory + 8)).toBe(flashBytes - 0x1_0000);
}

async function expectFirmwareLayout(board: BoardId, result: BuildResult) {
  const { hal, flashBytes } = getBoard(board);
  if (hal === "rp2") {
    const region = path.join(path.dirname(result.elfPath), "linker", "pico_flash_region.ld");
    expect(await Bun.file(region).text()).toBe(
      `FLASH(rx) : ORIGIN = 0x10000000, LENGTH = ${flashBytes}\n`,
    );
  }
  const expected = ESP32_IMAGES.find((item) => item.board === board);
  if (expected) {
    expect(result.sections.find(({ name }) => name === ".flash.text")).toMatchObject({
      inFlash: true,
      inSram: false,
    });
    expect(result.sections.find(({ name }) => name === ".iram0.text")).toMatchObject({
      inFlash: true,
      inSram: true,
    });
    const image = Buffer.from(await Bun.file(result.artifactPath).bytes());
    for (const offset of [expected.bootloaderOffset, 0x1_0000]) {
      expect(image[offset + 3]).toBe(expected.flashHeader);
      expect(image.readUInt16LE(offset + 12)).toBe(expected.chipId);
    }
    expectFactoryPartition(image, flashBytes);
  }
}

async function firmwareOptions(board: BoardId) {
  const { flashBytes, hal } = getBoard(board);
  const appSource = path.join(workDir, `${board}.c`);
  const options = { board, appSource, outDir: path.join(workDir, board) };
  const size =
    hal === "rp2" ? `_Static_assert(PICO_FLASH_SIZE_BYTES == ${flashBytes}, "flash size");\n` : "";
  await Bun.write(appSource, size + firmwareApp(board));
  if (hal !== "rp2") {
    return options;
  }
  const runtimeDir = path.join(workDir, `runtime-${board}`);
  await cp(path.join(ROOT, "runtime"), runtimeDir, { recursive: true });
  const feather =
    board === "feather-rp2040"
      ? "#ifndef ADAFRUIT_FEATHER_RP2040\n#error wrong board header\n#endif\n"
      : "";
  await Bun.write(
    path.join(runtimeDir, "hal-rp2/board_check.c"),
    `#include "pico.h"\n${size}${feather}`,
  );
  return { ...options, runtimeDir };
}

test.skipIf(readyBoards.length === 0).each(readyBoards)(
  "%s firmware builds, then rebuilds incrementally",
  async (board) => {
    const { hal, flashBytes, sramBytes } = getBoard(board);
    const options = await firmwareOptions(board);
    const cold = await buildFirmware(options);
    const warm = await buildFirmware(options);
    console.log(
      `${board}: cold ${cold.durationMs.toFixed(0)} ms, warm ${warm.durationMs.toFixed(0)} ms, ` +
        `flash ${warm.flashBytes} B, sram ${warm.sramBytes} B`,
    );
    expect([cold.halCacheHit, warm.halCacheHit]).toEqual([false, true]);
    await expectNoHeap(warm);
    await expectFirmwareLayout(board, warm);
    expect(warm.artifactFormat).toBe(FORMATS[hal]);
    expect(Bun.file(warm.artifactPath).size).toBeGreaterThan(0);
    expect(warm.flashBytes).toBeLessThan(board === "arduino-nano" ? 8192 : flashBytes);
    expect(warm.sramBytes).toBeLessThan(board === "arduino-nano" ? 1024 : sramBytes);
    expect(warm.durationMs).toBeLessThan(1500);
  },
  60_000,
);

/* ---- Radios ---- */

const RADIO_MODES: Record<"wifi" | "ble" | "both", BuildFeatures> = {
  wifi: { wifi: true },
  ble: { ble: true },
  both: { wifi: true, ble: true },
};

/** Flash and SRAM of `radioApp` without radios, measured before the HALs had any. */
const WIRED_BYTES: Record<string, [flash: number, sram: number]> = {
  esp32c3: [209_072, 62_176],
  esp32s3: [232_683, 80_607],
  esp32c6: [184_600, 61_862],
  esp32c5: [215_452, 65_506],
  rp2040: [264_272, 11_148],
  rp2350: [263_696, 10_760],
};
const boardsWith = (radio: "wifi" | "ble") =>
  BOARD_IDS.filter((id) => getBoard(id).wireless.includes(radio));
const WIFI_BOARDS = boardsWith("wifi");
const BLE_BOARDS = boardsWith("ble");
const readyRadioBoards = readyBoards.filter((id) => BLE_BOARDS.includes(id));
const wifiOnlyBoards = WIFI_BOARDS.filter((id) => !BLE_BOARDS.includes(id));
const readyWifiOnlyBoards = wifiOnlyBoards.filter((id) => readyBoards.includes(id));

/** Reaches every radio function of the HAL, so that the linker has to resolve all of them. */
const RADIO_TASKS = `#include "panio_rt.h"

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
static panio_poll_t wifi_task(void *frame, const panio_ctx_t *ctx) {
  static panio_wifi_err_t err;
  static uint16_t status, len;
  static char rx[512];
  uint8_t *step = frame;
  switch ((*step)++) {
    case 0:
      panio_hal_wifi_connect_async("ssid", "password", ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 1:
      panio_hal_wifi_http_async(PANIO_HTTP_POST, "http://example.com/", "{}", "application/json", rx,
                                sizeof rx, &status, &len, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    default:
      if (panio_hal_wifi_is_connected() && panio_hal_wifi_rssi() < 0) panio_hal_uart_log(rx);
      panio_hal_uart_log(panio_hal_wifi_ip());
      panio_hal_wifi_disconnect();
      return PANIO_POLL_READY;
  }
}
#endif

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
static panio_poll_t server_task(void *frame, const panio_ctx_t *ctx) {
  static panio_wifi_err_t wifi_err;
  static panio_tcp_err_t err;
  static uint8_t rx[64];
  static uint16_t len;
  uint8_t *step = frame;
  switch ((*step)++) {
    case 0:
      panio_hal_wifi_start_ap_async("panio", "password", 0, ctx->task_id, &wifi_err);
      return PANIO_POLL_PENDING;
    case 1:
      panio_hal_tcp_listen(80, 4);
      panio_hal_tcp_accept_async(0, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 2:
      panio_hal_tcp_recv_async(0, rx, sizeof rx, 5000, &len, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 3:
      panio_hal_tcp_send_async(0, rx, len, 0, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    default:
      panio_hal_tcp_stop();
      panio_hal_wifi_stop_ap();
      return PANIO_POLL_READY;
  }
}
#endif

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
static const panio_ble_char_def_t chars[] = {
    {"180f", "2a19", PANIO_BLE_PROP_READ | PANIO_BLE_PROP_NOTIFY, 1},
    {"12345678-1234-5678-1234-56789abcdef0", "12345678-1234-5678-1234-56789abcdef1",
     PANIO_BLE_PROP_READ | PANIO_BLE_PROP_WRITE, 20},
};

static panio_poll_t ble_task(void *frame, const panio_ctx_t *ctx) {
  static panio_ble_err_t err;
  uint8_t *step = frame;
  if ((*step)++ > 0) return PANIO_POLL_READY;
  panio_hal_ble_start_adv_async(ctx->task_id, &err);
  return PANIO_POLL_PENDING;
}

static void on_ble_write(const panio_isr_event_t *event, void *ctx) {
  (void)ctx;
  uint8_t value[20];
  uint16_t len = panio_hal_ble_char_read(event->id, value, sizeof value);
  panio_hal_ble_char_write(0, value, len, true);
  if (!panio_hal_ble_is_connected()) panio_hal_ble_stop_adv();
}
#endif

static void start_radios(panio_rt_t *rt) {
  static uint8_t steps[3];
  (void)rt, (void)steps;
#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
  panio_rt_spawn(rt, wifi_task, &steps[0]);
#endif
#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
  panio_hal_ble_configure("panio", chars, 2);
  panio_rt_on_event(rt, PANIO_EVENT_BLE_WRITE, 1, on_ble_write, NULL);
  panio_rt_spawn(rt, ble_task, &steps[1]);
#endif
#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
  panio_rt_spawn(rt, server_task, &steps[2]);
#endif
}
`;

function radioApp(board: BoardId): string {
  return RADIO_TASKS + firmwareApp(board).replace("panio_rt_run(&rt);", "start_radios(&rt);\n  $&");
}

async function buildRadioApp(board: BoardId, mode: string, features?: BuildFeatures) {
  const { hal, flashBytes, sramBytes } = getBoard(board);
  const outDir = path.join(workDir, `${board}-${mode}`);
  const appSource = path.join(outDir, "radio.c");
  await Bun.write(appSource, radioApp(board));
  const result = await buildFirmware({ board, appSource, outDir, ...(features && { features }) });
  console.log(`${board} ${mode}: flash ${result.flashBytes} B, sram ${result.sramBytes} B`);
  const image = await Bun.file(result.artifactPath).bytes();
  const magic = hal === "esp32" ? image[0x1_0000] : new DataView(image.buffer).getUint32(0, true);
  expect(magic).toBe(hal === "esp32" ? 0xe9 : 0x0a32_4655);
  expect(parseElf32(await Bun.file(result.elfPath).bytes()).flashBytes).toBe(result.flashBytes);
  expect(result.flashBytes).toBeLessThan(flashBytes);
  expect(result.sramBytes).toBeLessThan(sramBytes);
  return result;
}

test.skipIf(readyWifiOnlyBoards.length === 0).each(readyWifiOnlyBoards)(
  "%s links Wi-Fi and the web server without a BLE stack",
  async (board) => {
    const wired = await buildRadioApp(board, "wired");
    const wifi = await buildRadioApp(board, "wifi", RADIO_MODES.wifi);
    const http = await buildRadioApp(board, "http", { http: true });
    expect(new Set([wired, wifi, http].map(({ halArchive }) => halArchive)).size).toBe(3);
    expect(wifi.flashBytes).toBeGreaterThan(wired.flashBytes);
    expect(http.flashBytes).toBeGreaterThan(wifi.flashBytes);
  },
  60_000,
);

test.skipIf(readyRadioBoards.length === 0).each(readyRadioBoards)(
  "%s links radios only when asked to",
  async (board) => {
    const wired = await buildRadioApp(board, "wired");
    const off = await buildRadioApp(board, "off", { wifi: false, ble: false });
    const wifi = await buildRadioApp(board, "wifi", RADIO_MODES.wifi);
    const ble = await buildRadioApp(board, "ble", RADIO_MODES.ble);
    const both = await buildRadioApp(board, "both", RADIO_MODES.both);

    const [flash = 0, sram = 0] = WIRED_BYTES[getBoard(board).mcu] ?? [];
    expect(wired.flashBytes).toBeLessThan(flash + 1024);
    expect(wired.sramBytes).toBeLessThan(sram + 256);
    expect(off.halArchive).toBe(wired.halArchive);
    expect(new Set([wired, wifi, ble, both].map(({ halArchive }) => halArchive)).size).toBe(4);
    for (const one of [wifi, ble]) {
      expect(one.flashBytes).toBeGreaterThan(wired.flashBytes);
      expect(one.sramBytes).toBeGreaterThan(wired.sramBytes);
      expect(both.flashBytes).toBeGreaterThan(one.flashBytes);
      expect(both.sramBytes).toBeGreaterThan(one.sramBytes);
    }
  },
  120_000,
);

const RADIO_HOST_APP = `#include <stdio.h>
#include "mock_hal.h"

static panio_rt_t rt;

static panio_poll_t join(void *frame, const panio_ctx_t *ctx) {
  static panio_wifi_err_t err;
  uint8_t *step = frame;
  if ((*step)++ > 0) return printf("%d %s\\n", err, panio_hal_wifi_ip()), PANIO_POLL_READY;
  panio_hal_wifi_connect_async("ssid", "", ctx->task_id, &err);
  return PANIO_POLL_PENDING;
}

int main(void) {
  static const panio_ble_char_def_t chars[] = {{"180f", "2a19", PANIO_BLE_PROP_WRITE, 4}};
  uint8_t step = 0, value[4];
  mock_reset(0);
  panio_rt_init(&rt);
  panio_hal_ble_configure("panio", chars, 1);
  mock_ble_link(true);
  mock_ble_write(0, "abc", 3);
  panio_rt_spawn(&rt, join, &step);
  mock_run_for(&rt, 1000);
  printf("%d\\n", panio_hal_ble_char_read(0, value, sizeof value));
  return 0;
}
`;

test("host apps with both radios run against the mock HAL", async () => {
  const outDir = path.join(workDir, "radio-host");
  const appSource = path.join(outDir, "app.c");
  await Bun.write(appSource, RADIO_HOST_APP);
  const { elfPath } = await buildFirmware({
    board: "picow",
    target: "host",
    features: RADIO_MODES.both,
    appSource,
    outDir,
    halSources: [MOCK_HAL],
  });
  const { stdout } = Bun.spawnSync([elfPath], { timeout: 5000 });
  expect(stdout.toString()).toBe("0 192.168.4.2\n3\n");
}, 30_000);

test.each(wifiOnlyBoards)("%s rejects BLE", async (board) => {
  const options = { board, appSource: "unused.c", outDir: path.join(workDir, "rejected") };
  const build = buildFirmware({ ...options, features: RADIO_MODES.both });
  await expect(build).rejects.toThrow(`${getBoard(board).name} has no ble radio`);
});

test.each(BOARD_IDS.filter((id) => !WIFI_BOARDS.includes(id)))(
  "%s builds reject radios",
  async (board) => {
    const options = { board, appSource: "unused.c", outDir: path.join(workDir, "rejected") };
    const { name } = getBoard(board);
    for (const radio of ["wifi", "ble"] as const) {
      const build = buildFirmware({ ...options, features: { [radio]: true } });
      await expect(build).rejects.toThrow(`${name} has no ${radio} radio`);
    }
    for (const server of ["http", "ws"] as const) {
      const build = buildFirmware({ ...options, features: { [server]: true } });
      await expect(build).rejects.toThrow(`${name} has no wifi radio`);
    }
  },
);

test("the web server is compiled only when asked for", async () => {
  const runtimeDir = path.join(workDir, "server-runtime");
  await cp(path.join(ROOT, "runtime"), runtimeDir, { recursive: true });
  await appendFile(path.join(runtimeDir, "http/panio_http.h"), "#define SERVER 7\n");
  await Bun.write(path.join(runtimeDir, "http/panio_http.c"), "int panio_http;\n");
  await Bun.write(path.join(runtimeDir, "http/panio_ws.c"), "int panio_ws;\n");
  const outDir = path.join(workDir, "server-host");
  const appSource = path.join(outDir, "app.c");
  await Bun.write(
    appSource,
    `#include "panio_hal.h"
#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
#include "panio_http.h"
int main(void) { return SERVER + PANIO_TCP_OK; }
#else
int main(void) { return 0; }
#endif
`,
  );
  const serverFiles = async (features: BuildFeatures) => {
    const events: BuildEvent[] = [];
    const { elfPath } = await buildFirmware({
      board: "picow",
      target: "host",
      features,
      appSource,
      outDir,
      runtimeDir,
      halSources: [MOCK_HAL],
      onEvent: (event) => events.push(event),
    });
    const names = compiledFiles(events).filter((name) => /^panio_(?:http|ws)\.c$/u.test(name));
    return { names: names.toSorted(), exitCode: Bun.spawnSync([elfPath]).exitCode };
  };
  expect(await serverFiles({})).toEqual({ names: [], exitCode: 0 });
  expect(await serverFiles({ wifi: true })).toEqual({ names: [], exitCode: 0 });
  expect(await serverFiles({ http: true })).toEqual({ names: ["panio_http.c"], exitCode: 7 });
  expect(await serverFiles({ ws: true })).toEqual({
    names: ["panio_http.c", "panio_ws.c"],
    exitCode: 7,
  });
}, 30_000);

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
const EM_XTENSA = 94;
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

  test.each([
    ["esp32", 0x400d_0000, false],
    ["esp32", 0x3ff8_1ff0, false],
    ["esp32", 0x4037_0000, false],
    ["esp32", 0x403f_fffc, false],
    ["esp32-s3", 0x4037_0000, true],
    ["esp32-s3", 0x403d_fffc, true],
    ["esp32-s3", 0x403e_0000, false],
  ] as const)("%s classifies .text at %i by target address", (board, address, inSram) => {
    const file = makeElf(EM_XTENSA, [
      { name: ".text", address, load: address, bytes: 4, flags: ALLOC },
    ]);
    const elf = parseElf32(file, getBoard(board).arch);
    expect(elf.sections[0]).toMatchObject({ inFlash: true, inSram });
  });

  test.each([
    ["esp32", { iram: 0x4008_0000, dram: 0x3ffb_db60, code: 0x400d_0020, constants: 0x3f40_0020 }],
    [
      "esp32-s3",
      { iram: 0x4037_4000, dram: 0x3fc9_0000, code: 0x4200_0020, constants: 0x3c00_0020 },
    ],
  ])(
    "%s counts RAM as SRAM and mapped flash only as flash",
    (_, { iram, dram, code, constants }) => {
      const elf = makeElf(EM_XTENSA, [
        { name: ".iram0.text", address: iram, load: iram, bytes: 1000, flags: ALLOC },
        { name: ".dram0.data", address: dram, load: dram, bytes: 200, flags: WRITE_ALLOC },
        { name: ".dram0.bss", address: dram + 200, bytes: 30, flags: WRITE_ALLOC },
        {
          name: ".flash.rodata",
          address: constants,
          load: constants,
          bytes: 4000,
          flags: WRITE_ALLOC,
        },
        { name: ".flash.text", address: code, load: code, bytes: 50_000, flags: ALLOC },
      ]);
      const { sramBytes, flashBytes } = parseElf32(elf);
      expect({ sramBytes, flashBytes }).toEqual({ sramBytes: 1230, flashBytes: 55_200 });
    },
  );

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

interface EspAddresses {
  ram: number;
  text: number;
  descriptor: number;
}

const CHIP_MEMORY: Record<string, EspAddresses> = {
  esp32: { ram: 0x4008_0000, text: 0x400d_0020, descriptor: 0x3f40_0020 },
  esp32c3: { ram: 0x4038_0000, text: 0x4200_0020, descriptor: 0x3c00_0020 },
  esp32s3: { ram: 0x4037_8000, text: 0x4200_0020, descriptor: 0x3c01_0020 },
  esp32c6: { ram: 0x4080_0000, text: 0x4200_0020, descriptor: 0x4201_0020 },
  esp32c5: { ram: 0x4080_0000, text: 0x4200_0020, descriptor: 0x4201_0020 },
};

describe("ESP32 images", () => {
  test.each(ESP32_IMAGES)(
    "$board places its bootloader and factory partition",
    ({ board, bootloaderOffset }) => {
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
      expectFactoryPartition(Buffer.from(merged), flashBytes);
      expect(partitionTable.subarray(0, 2)).toEqual(Uint8Array.of(0xaa, 0x50));
    },
  );

  test("a bootloader that reaches the partition table is rejected", () => {
    const input = { partitionTable: new Uint8Array(), application: new Uint8Array() };
    const bootloader = new Uint8Array(0x7000);
    expect(() => packEsp32MergedImage({ board: "esp32-c5", bootloader, ...input })).toThrow(
      "overlaps the partition table",
    );
  });

  test.each(ESP32_IMAGES)(
    "$board application image maps flash segments in place",
    ({ board, chipId, flashHeader }) => {
      const { flashBytes, mcu, arch } = getBoard(board);
      const memory = CHIP_MEMORY[mcu];
      if (!memory) throw new Error(`Missing test addresses for ${mcu}`);
      const { ram, text, descriptor } = memory;
      const elf = makeElf(arch === "riscv32" ? EM_RISCV : EM_XTENSA, [
        { name: ".iram0.text", address: ram, load: ram, bytes: 1002, flags: ALLOC },
        { name: ".flash.text", address: text, load: text, bytes: 5000, flags: ALLOC },
        { name: ".flash.appdesc", address: descriptor, load: descriptor, bytes: 256, flags: ALLOC },
      ]);
      const image = Buffer.from(elfToEspImage(parseElf32(elf, arch), { board, flashBytes }));
      expect(image[0]).toBe(0xe9);
      expect(image[3]).toBe(flashHeader);
      expect(image.readUInt16LE(12)).toBe(chipId);

      const loaded: [address: number, data: Buffer][] = [];
      let offset = 24;
      let checksum = 0xef;
      for (let i = 0; i < (image[1] ?? 0); i += 1) {
        const address = image.readUInt32LE(offset);
        const data = image.subarray(offset + 8, offset + 8 + image.readUInt32LE(offset + 4));
        if (address === text || address === descriptor) {
          expect((offset + 8) % 0x1_0000).toBe(address % 0x1_0000);
        }
        loaded.push([address, data]);
        for (const byte of data) checksum ^= byte;
        offset += 8 + data.byteLength;
      }
      // RAM starts to fill the gap in front of the mapped code, zeros do the rest
      expect(loaded.map(([address]) => address)).toEqual([descriptor, ram, 0, text]);
      expect(loaded.at(-1)?.[1].subarray(0, 5000)).toEqual(
        Buffer.from(pattern(".flash.text", 5000)),
      );
      expect(image.at(-33)).toBe(checksum);
      expect(image.subarray(-32)).toEqual(
        createHash("sha256").update(image.subarray(0, -32)).digest(),
      );
    },
  );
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
  esp32: { defines: ["-DPANIO_CORES=2"], cpu: "-fstrict-volatile-bitfields" },
  "m5stickc-plus2": {
    defines: ["-DPANIO_CORES=2", "-DPANIO_ESP32_POWER_HOLD_PIN=4"],
    cpu: "-fstrict-volatile-bitfields",
  },
  pico: { defines: ["-DPANIO_CORES=2"], cpu: "-mcpu=cortex-m0plus" },
  picow: { defines: ["-DPANIO_CORES=2", "-DPANIO_BOARD_CYW43=1"], cpu: "-mcpu=cortex-m0plus" },
  pico2: { defines: ["-DPANIO_CORES=2"], cpu: "-mcpu=cortex-m33" },
  pico2w: { defines: ["-DPANIO_CORES=2", "-DPANIO_BOARD_CYW43=1"], cpu: "-mcpu=cortex-m33" },
  "pico-lipo": { defines: ["-DPANIO_CORES=2"], cpu: "-mcpu=cortex-m0plus" },
  "maker-pi-pico-mini-w": {
    defines: ["-DPANIO_CORES=2", "-DPANIO_BOARD_CYW43=1"],
    cpu: "-mcpu=cortex-m0plus",
  },
  "feather-rp2040": { defines: ["-DPANIO_CORES=2"], cpu: "-mcpu=cortex-m0plus" },
  "beetle-rp2350": { defines: ["-DPANIO_CORES=2"], cpu: "-mcpu=cortex-m33" },
  "ws-rp2040-round": { defines: ["-DPANIO_CORES=2"], cpu: "-mcpu=cortex-m0plus" },
  "esp32-c3-supermini": { defines: ["-DPANIO_CORES=1"], cpu: "-march=rv32imc_zicsr_zifencei" },
  "esp32-c3-oled": { defines: ["-DPANIO_CORES=1"], cpu: "-march=rv32imc_zicsr_zifencei" },
  "esp32-c6-supermini": { defines: ["-DPANIO_CORES=1"], cpu: "-march=rv32imac_zicsr_zifencei" },
  "xiao-esp32-s3": { defines: ["-DPANIO_CORES=2"], cpu: "-mlongcalls" },
  "esp32-s3-n16r8": {
    defines: ["-DPANIO_CORES=2", "-DPANIO_ESP32_RGB_LED_PIN=48"],
    cpu: "-mlongcalls",
  },
  "esp32-s3-supermini": {
    defines: ["-DPANIO_CORES=2", "-DPANIO_ESP32_RGB_LED_PIN=48"],
    cpu: "-mlongcalls",
  },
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

test.each([
  [{}, []],
  [{ wifi: false, ble: false }, []],
  [{ wifi: true }, ["-DPANIO_USE_WIFI=1"]],
  [{ ble: true }, ["-DPANIO_USE_BLE=1"]],
  [{ wifi: true, ble: true }, ["-DPANIO_USE_WIFI=1", "-DPANIO_USE_BLE=1"]],
  [{ http: true }, ["-DPANIO_USE_WIFI=1", "-DPANIO_USE_HTTP=1"]],
  [{ ws: true, http: false }, ["-DPANIO_USE_WIFI=1", "-DPANIO_USE_HTTP=1", "-DPANIO_USE_WS=1"]],
])("radio flags for %j", (features, added) => {
  const board = getBoard("picow");
  const { defines } = boardFlags(board, features);
  expect(defines).toEqual([...boardFlags(board).defines, ...added]);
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

  test("the installed ESP32-S3 archive also serves classic ESP32 without a download", async () => {
    const search = isolated("xtensa");
    const root = path.join(
      search.cacheDir,
      "toolchains",
      "xtensa-esp32s3-elf-gcc-esp-14.2.0_20251107",
    );
    const tools = ["esp32", "esp32s3"].flatMap((chip) => [
      `bin/xtensa-${chip}-elf-gcc`,
      `bin/xtensa-${chip}-elf-gcc-ar`,
    ]);
    await Promise.all(tools.map(async (file) => Bun.write(path.join(root, file), "")));
    const { toolchains } = await doctor({ boards: ["esp32", "esp32-s3"], search });
    expect(toolchains.map(({ id, installed }) => ({ id, root: installed?.root }))).toEqual([
      { id: "xtensa-esp32-elf-gcc", root },
      { id: "xtensa-esp32s3-elf-gcc", root },
    ]);
  });

  test("a Pico SDK installed before the radio stacks were added is downloaded again", async () => {
    const search = isolated("old-pico-sdk");
    const root = path.join(search.cacheDir, "sdks", "pico-sdk-2.3.1");
    const old = ["src/rp2_common/pico_crt0/crt0.S", "lib/tinyusb/src/tusb.c"];
    const added = ["lib/lwip/src/core/init.c", "lib/btstack/src/btstack.h"];
    const located = async (files: string[]) => {
      await Promise.all(files.map(async (file) => Bun.write(path.join(root, file), "")));
      const { sdks } = await doctor({ search });
      return sdks.find(({ id }) => id === "pico-sdk")?.installed;
    };
    expect(await located([...old, "lib/cyw43-driver/src/cyw43.h"])).toBeNull();
    expect(await located(added)).toEqual({ root, origin: "cache" });
  });
});

const TRACK_B: BuildFeatures = {
  stepper: true,
  psram: true,
  camera: true,
  sd: true,
  pulse: true,
  bleCentral: true,
  audio: true,
  jpeg: true,
};

test("track B flags are opt-in and central includes the BLE stack", () => {
  const board = getBoard("picow");
  const off = Object.fromEntries(Object.keys(TRACK_B).map((key) => [key, false]));
  expect(boardFlags(board, off)).toEqual(boardFlags(board));
  for (const [feature, flag] of Object.entries({
    stepper: "STEPPER",
    psram: "PSRAM",
    camera: "CAMERA",
    sd: "SD",
    pulse: "PULSE",
    bleCentral: "BLE_CENTRAL",
    audio: "AUDIO",
    jpeg: "JPEG",
  })) {
    const base = boardFlags(board, { ble: feature === "bleCentral" }).defines;
    expect(boardFlags(board, { [feature]: true }).defines).toEqual([
      ...base,
      `-DPANIO_USE_${flag}=1`,
    ]);
  }
});

test("host archives isolate portable features and reuse an identical selection", async () => {
  const outDir = path.join(workDir, "portable");
  const appSource = path.join(outDir, "portable.c");
  await Bun.write(
    appSource,
    `#include "panio_rt.h"
#if PANIO_USE_PULSE
#include "panio_pulse_proto.h"
#endif
int main(void) {
#if PANIO_USE_PULSE
  return panio_dshot_pack(0, false, false);
#else
  return 0;
#endif
}`,
  );
  const options = {
    outDir,
    appSource,
    target: "host",
    board: "pico",
    halSources: [MOCK_HAL],
  } as const;
  const off = await buildFirmware(options);
  const events: BuildEvent[] = [];
  const selected = { ...options, features: { pulse: true } };
  const on = await buildFirmware({ ...selected, onEvent: (event) => events.push(event) });
  expect(off.halArchive).not.toEqual(on.halArchive);
  expect(compiledFiles(events).toSorted()).toEqual([
    "mock_hal.c",
    "panio_heap.c",
    "panio_pulse_proto.c",
    "panio_rt.c",
    "portable.c",
  ]);
  expect((await buildFirmware(selected)).halCacheHit).toBe(true);
});

const sleepBoards = readyBoards.filter((board) =>
  [
    "arduino-nano",
    "arduino-micro",
    "arduino-uno-v2",
    "pico",
    "picow",
    "pico2",
    "pico2w",
    "esp32",
    "esp32-s3",
    "esp32-c3",
    "esp32-c6",
    "esp32-c5",
  ].includes(board),
);

test.skipIf(!sleepBoards.length).each(sleepBoards)(
  "%s links timer and pin wake",
  async (board) => {
    const { wireless, hal } = getBoard(board);
    const outDir = path.join(workDir, board, "sleep");
    const appSource = path.join(outDir, "sleep.c");
    await Bun.write(
      appSource,
      `#include "panio_rt.h"
_Static_assert(sizeof(panio_rt_t) == ${hal === "avr" ? 312 : 844}, "executor size");
int main(void) {
  panio_hal_init();
  panio_sleep_cfg_t cfg = { .timer_ms = 1000, .wake_pin = 2, .wake_level = PANIO_WAKE_LEVEL_HIGH };
  if (panio_hal_wake_reason() == PANIO_WAKE_PIN) cfg.wake_pin = PANIO_PIN_NONE;
  panio_hal_deep_sleep(&cfg);
}`,
    );
    const features = { wifi: wireless.includes("wifi"), ble: wireless.includes("ble") };
    const result = await buildFirmware({ board, appSource, outDir, features });
    expect(result.flashBytes).toBeGreaterThan(0);
    expect(result.flashBytes).toBeLessThan(getBoard(board).flashBytes);
  },
  60_000,
);

const sdkProbes = {
  "hal-rp2/probe_ble_central.c": `#include "hal_rp2_internal.h"
#include "ble/gatt_client.h"
int probe(void) {
  gatt_client_init();
  return 0;
}`,
  "hal-esp32/probe_camera.c": `#include "hal_esp32_internal.h"
#include "esp_camera.h"
#include "esp_vfs_fat.h"
#include "driver/gptimer.h"
#include "driver/i2s_std.h"
int probe(void) {
  return esp_camera_init(NULL) + esp_vfs_fat_sdspi_mount("/sdcard", NULL, NULL, NULL, NULL)
       + gptimer_new_timer(NULL, NULL) + i2s_new_channel(NULL, NULL, NULL);
}`,
};

async function writeProbeRuntime(outDir: string): Promise<string> {
  const runtimeDir = path.join(outDir, "runtime");
  await cp(path.join(ROOT, "runtime"), runtimeDir, { recursive: true });
  for (const [file, code] of Object.entries(sdkProbes)) {
    await Bun.write(path.join(runtimeDir, file), code);
  }
  return runtimeDir;
}

test.each(["picow", "esp32-s3"] as const)(
  "%s selects portable sources and SDK components",
  async (board) => {
    if (!readyBoards.includes(board)) return;
    const outDir = path.join(workDir, board, "track-b");
    const appSource = path.join(outDir, "features.c");
    const events: BuildEvent[] = [];
    await Bun.write(
      appSource,
      `#include "panio_rt.h"
#include "panio_stepper_ramp.h"
#include "panio_sd_spi.h"
#include "panio_pulse_proto.h"
#include "panio_pdm_cic.h"
#include "panio_jpeg.h"
_Static_assert(sizeof(panio_rt_t) == 844 && PANIO_STEPPER_MAX_SLOTS == 4, "layout");
int probe(void);
int main(void) {
  panio_hal_init();
  return probe() + panio_dshot_pack(1, false, false) + panio_sd_crc7(NULL, 0);
}`,
    );
    const result = await buildFirmware({
      board,
      appSource,
      outDir,
      runtimeDir: await writeProbeRuntime(outDir),
      features: { ...TRACK_B, bleCentral: board === "picow" },
      onEvent: (event) => events.push(event),
    });
    expect(compiledFiles(events)).toEqual(
      expect.arrayContaining([
        "panio_stepper_ramp.c",
        "panio_sd_spi.c",
        "panio_pulse_proto.c",
        "panio_pdm_cic.c",
        "panio_jpeg.c",
        ...(board === "picow" ? ["ff.c", "ffunicode.c", "gatt_client.c"] : []),
      ]),
    );
    expect(result.flashBytes).toBeLessThan(getBoard(board).flashBytes);
  },
  60_000,
);
