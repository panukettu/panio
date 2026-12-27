import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type BoardId, getBoard } from "#boards";
import {
  type BuildFeatures,
  type FirmwareSize,
  buildFirmware,
  defaultSearch,
  doctor,
} from "#builder";

/** An access point with a web server, a Wi-Fi client or neither, depending on the features. */
const APP = `#include "panio_rt.h"

static panio_rt_t rt;

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
static panio_poll_t radio_task(void *frame, const panio_ctx_t *ctx) {
  static const uint8_t page[] = "HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok";
  static panio_wifi_err_t wifi_err;
  static panio_tcp_err_t err;
  static uint8_t rx[512];
  static uint16_t len;
  uint8_t *step = frame;
  switch ((*step)++) {
    case 0:
      panio_hal_wifi_start_ap_async("panio", "password", 0, ctx->task_id, &wifi_err);
      return PANIO_POLL_PENDING;
    case 1:
      panio_hal_uart_log(panio_hal_wifi_ap_ip());
      panio_hal_tcp_listen(80, 4);
      panio_hal_tcp_accept_async(0, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 2:
      panio_hal_tcp_recv_async(0, rx, sizeof rx, 5000, &len, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 3:
      panio_hal_tcp_send_async(0, page, sizeof page - 1, PANIO_TCP_SEND_STATIC, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    default:
      if (panio_hal_tcp_is_open(0)) panio_hal_tcp_close(0);
      if (panio_hal_tcp_port() != 0) panio_hal_tcp_stop();
      if (panio_hal_wifi_is_ap_active()) panio_hal_wifi_stop_ap();
      return PANIO_POLL_READY;
  }
}
#elif defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
static panio_poll_t radio_task(void *frame, const panio_ctx_t *ctx) {
  static panio_wifi_err_t err;
  uint8_t *step = frame;
  if ((*step)++ == 0) {
    panio_hal_wifi_connect_async("ssid", "password", ctx->task_id, &err);
    return PANIO_POLL_PENDING;
  }
  if (panio_hal_wifi_is_connected()) panio_hal_uart_log(panio_hal_wifi_ip());
  panio_hal_wifi_disconnect();
  return PANIO_POLL_READY;
}
#else
static panio_poll_t radio_task(void *frame, const panio_ctx_t *ctx) {
  (void)frame, (void)ctx;
  return PANIO_POLL_READY;
}
#endif

int main(void) {
  static uint8_t step;
  panio_hal_init();
  panio_rt_init(&rt);
  panio_rt_spawn(&rt, radio_task, &step);
  panio_rt_run(&rt);
}
`;

const MODES = {
  wired: {},
  wifi: { wifi: true },
  http: { wifi: true, http: true },
  ws: { wifi: true, http: true, ws: true },
} satisfies Record<string, BuildFeatures>;

type Mode = keyof typeof MODES;
type Bytes = readonly [flash: number, sram: number];

/** Sizes of `APP` before the HALs had an access point and a TCP server. */
const BASELINE: Partial<Record<BoardId, Readonly<Record<"wired" | "wifi", Bytes>>>> = {
  "esp32-c3": { wired: [185_552, 56_886], wifi: [831_858, 90_308] },
  "esp32-c6": { wired: [161_118, 56_816], wifi: [849_922, 116_802] },
  "esp32-s3": { wired: [201_151, 74_923], wifi: [761_223, 110_987] },
  "esp32-c5": { wired: [192_046, 60_300], wifi: [884_026, 121_942] },
  picow: { wired: [19_980, 7676], wifi: [300_448, 42_036] },
  pico2w: { wired: [19_696, 7232], wifi: [297_584, 41_208] },
};

const SERVER_SYMBOLS = ["panio_hal_tcp_", "panio_hal_wifi_start_ap_async", "panio_dhcp_start"];

const STRICT_FLAGS = ["-Wall", "-Wextra", "-Werror"];
const STRICT_FILES = /^(?:panio_net_lwip|panio_dhcp|hal_\w+_wifi)\.c$/u;

const workDir = await mkdtemp(path.join(tmpdir(), "panio-http-mcu-"));
const search = { ...defaultSearch(), cacheDir: path.join(workDir, "cache") };
const boards = Object.keys(BASELINE) as BoardId[];
const readiness = await doctor({ boards, search });
const readyBoards = readiness.boards.filter(({ ready }) => ready).map(({ board }) => board);

const strictFiles = new Set<string>();
const spawn = Bun.spawn;

/** Every build compiles the network HAL with the real flags plus the strict ones. */
function spawnStrictly(command: string[], options: object) {
  const source = path.basename(command[command.indexOf("-c") + 1] ?? "");
  const isStrict = STRICT_FILES.test(source);
  if (isStrict) strictFiles.add(source);
  return spawn(isStrict ? [...command, ...STRICT_FLAGS] : command, options);
}

beforeEach(() => {
  strictFiles.clear();
  spyOn(Bun, "spawn").mockImplementation(spawnStrictly as typeof Bun.spawn);
});

afterEach(() => {
  spyOn(Bun, "spawn").mockRestore();
});

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

interface Firmware extends FirmwareSize {
  readonly serverSymbols: readonly string[];
}

async function build(board: BoardId, mode: Mode): Promise<Firmware> {
  const outDir = path.join(workDir, `${board}-${mode}`);
  const appSource = path.join(outDir, "app.c");
  await Bun.write(appSource, APP);
  const features = MODES[mode];
  const { elfPath, ...size } = await buildFirmware({ board, appSource, outDir, features, search });
  console.log(`${board} ${mode}: flash ${size.flashBytes} B, sram ${size.sramBytes} B`);
  const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
  return { ...size, serverSymbols: SERVER_SYMBOLS.filter((symbol) => elf.includes(symbol)) };
}

test.skipIf(readyBoards.length === 0).each(readyBoards)(
  "%s pays for the access point and the TCP server only when it serves",
  async (board) => {
    const { hal, flashBytes, sramBytes } = getBoard(board);
    for (const mode of ["wired", "wifi"] as const) {
      const firmware = await build(board, mode);
      const [flash, sram] = BASELINE[board]?.[mode] ?? [0, 0];
      expect(firmware.serverSymbols).toEqual([]);
      expect(firmware.flashBytes).toBeLessThan(flash + 256);
      expect(firmware.sramBytes).toBeLessThan(sram + 64);
    }
    for (const mode of ["http", "ws"] as const) {
      const firmware = await build(board, mode);
      expect(firmware.serverSymbols).toEqual(
        hal === "rp2" ? SERVER_SYMBOLS : SERVER_SYMBOLS.slice(0, 2),
      );
      expect(firmware.flashBytes).toBeLessThan(flashBytes);
      expect(firmware.sramBytes).toBeLessThan(sramBytes);
    }
    expect([...strictFiles].toSorted()).toEqual([
      `hal_${hal}_wifi.c`,
      ...(hal === "rp2" ? ["panio_dhcp.c"] : []),
      "panio_net_lwip.c",
    ]);
  },
  120_000,
);
