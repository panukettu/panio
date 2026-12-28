import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type BoardId, getBoard } from "#boards";
import { type BuildFeatures, buildFirmware, defaultSearch, doctor } from "#builder";

import { linkBuildPackages } from "../link-panio.ts";

const APP = `#include "panio_rt.h"

_Static_assert(sizeof(panio_rt_t) == 916, "executor size");
static panio_rt_t rt;

static panio_poll_t advertise(void *frame, const panio_ctx_t *ctx) {
  static panio_ble_err_t err;
  uint8_t *step = frame;
  if ((*step)++ > 0) return PANIO_POLL_READY;
  panio_hal_ble_start_adv_async(ctx->task_id, &err);
  return PANIO_POLL_PENDING;
}

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
#define RADAR "0000fff0-0000-1000-8000-00805f9b34fb"

static panio_poll_t talk(void *frame, const panio_ctx_t *ctx) {
  static const uint8_t command[] = {0xfd, 0xfc, 0xfb, 0xfa};
  static panio_ble_scan_result_t found[4];
  static panio_ble_err_t err;
  static uint8_t count, bytes[64];
  static uint16_t len;
  uint8_t *step = frame;
  switch ((*step)++) {
    case 0:
      panio_hal_ble_scan_async(3000, found, 4, &count, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 1:
      panio_hal_ble_connect_async(found[0].addr, found[0].addr_type, 5000, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 2:
      panio_hal_ble_gatt_read_async("180a", "2a24", bytes, sizeof bytes, &len, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 3:
      panio_hal_ble_gatt_write_async(RADAR, "fff2", command, sizeof command, *step & 1,
                                     ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 4:
      panio_hal_ble_gatt_subscribe_async(RADAR, "fff1", bytes, sizeof bytes, &len, 1000,
                                         ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    default:
      if (panio_hal_ble_central_is_connected()) panio_hal_ble_disconnect_central();
      return PANIO_POLL_READY;
  }
}
#endif

int main(void) {
  static const panio_ble_char_def_t chars[] = {
      {.service_uuid = "181a", .uuid = "2a6e", .props = PANIO_BLE_PROP_READ, .max_len = 4}};
  static uint8_t steps[2];
  panio_hal_init();
  panio_hal_ble_configure("panio", chars, 1);
  panio_rt_init(&rt);
  panio_rt_spawn(&rt, advertise, &steps[0]);
#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
  panio_rt_spawn(&rt, talk, &steps[1]);
#endif
  panio_rt_run(&rt);
}
`;

const BOARDS: readonly BoardId[] = [
  "esp32-s3",
  "esp32-c3",
  "esp32-c6",
  "esp32-c5",
  "picow",
  "pico2w",
];
const RUNTIME = path.join(import.meta.dir, "..", "..", "runtime");
const BTSTACK_CONFIG = path.join("hal-rp2", "btstack_config.h");
const CENTRAL_CONFIG = /#if defined\(PANIO_USE_BLE_CENTRAL\)[^]*?\n#endif\n(?=\n#endif)/u;
const CENTRAL_SYMBOLS = ["panio_hal_ble_scan_async", "panio_hal_ble_gatt_subscribe_async"];

const STRICT_FLAGS = ["-Wall", "-Wextra", "-Werror"];
const STRICT_FILES = /^(?:app|hal_\w+_ble_central)\.c$/u;

const workDir = await mkdtemp(path.join(tmpdir(), "panio-ble-central-"));
const defaults = defaultSearch();
const search = { ...defaults, cacheDir: workDir };
await linkBuildPackages(defaults.cacheDir, workDir);
const readiness = await doctor({ boards: BOARDS, search });
const readyBoards = readiness.boards.filter(({ ready }) => ready).map(({ board }) => board);
const peripheralBoards = readyBoards.filter((board) => board === "esp32-c6" || board === "picow");

const strictFiles = new Set<string>();
const spawn = Bun.spawn;

function spawnStrictly(command: string[], options: object) {
  const source = path.basename(command[command.indexOf("-c") + 1] ?? "");
  if (!STRICT_FILES.test(source)) return spawn(command, options);
  strictFiles.add(source);
  return spawn([...command, ...STRICT_FLAGS], options);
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

interface FirmwareBuild {
  readonly board: BoardId;
  readonly name: string;
  readonly features: BuildFeatures;
  readonly runtimeDir?: string;
}

async function build({ board, name, ...options }: FirmwareBuild) {
  const outDir = path.join(workDir, `${board}-${name}`);
  const appSource = path.join(outDir, "app.c");
  await Bun.write(appSource, APP);
  const { elfPath, flashBytes, sramBytes } = await buildFirmware({
    ...options,
    board,
    appSource,
    outDir,
    search,
  });
  console.log(`${board} ${name}: flash ${flashBytes} B, sram ${sramBytes} B`);
  const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
  const symbols = CENTRAL_SYMBOLS.filter((symbol) => elf.includes(symbol));
  return { flashBytes, sramBytes, symbols };
}

async function runtimeWithoutCentral(): Promise<string> {
  const runtimeDir = path.join(workDir, "runtime-without-central");
  await cp(RUNTIME, runtimeDir, { recursive: true });
  await rm(path.join(runtimeDir, "hal-esp32", "hal_esp32_ble_central.c"), { force: true });
  await rm(path.join(runtimeDir, "hal-rp2", "hal_rp2_ble_central.c"), { force: true });
  const config = await Bun.file(path.join(RUNTIME, BTSTACK_CONFIG)).text();
  expect(config).toMatch(CENTRAL_CONFIG);
  await Bun.write(path.join(runtimeDir, BTSTACK_CONFIG), config.replace(CENTRAL_CONFIG, ""));
  return runtimeDir;
}

test.skipIf(readyBoards.length === 0).each(readyBoards)(
  "%s links the central next to the peripheral without warnings",
  async (board) => {
    const { hal, flashBytes, sramBytes } = getBoard(board);
    const features = { ble: true, bleCentral: true };
    const firmware = await build({ board, name: "central", features });
    expect([...strictFiles].toSorted()).toEqual(["app.c", `hal_${hal}_ble_central.c`]);
    expect(firmware.symbols).toEqual(CENTRAL_SYMBOLS);
    expect(firmware.flashBytes).toBeLessThan(flashBytes);
    expect(firmware.sramBytes).toBeLessThan(sramBytes);
  },
  120_000,
);

test.skipIf(peripheralBoards.length === 0).each(peripheralBoards)(
  "%s pays nothing for the central in a peripheral",
  async (board) => {
    const features = { ble: true };
    const runtimeDir = await runtimeWithoutCentral();
    const peripheral = await build({ board, name: "peripheral", features });
    const reference = await build({ board, name: "reference", features, runtimeDir });
    expect(peripheral).toEqual({ ...reference, symbols: [] });
    expect([...strictFiles]).toEqual(["app.c"]);
  },
  120_000,
);
