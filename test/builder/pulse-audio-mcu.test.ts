import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import { buildFirmware, defaultSearch, doctor } from "#builder";

import { linkBuildPackages } from "../link-panio.ts";

const APP = `#include "panio_rt.h"
#if PANIO_USE_PULSE
#include "panio_pulse_proto.h"
static uint16_t tx[32], rx[96], count;
#else
static int16_t samples[256];
#endif

static panio_poll_t transfer(void *frame, const panio_ctx_t *ctx) {
  static panio_err_t err;
  panio_err_t started;
  uint8_t task = ctx->task_id;
  switch ((*(uint8_t *)frame)++) {
#if PANIO_USE_PULSE
    case 0:
      panio_dshot_encode(panio_dshot_pack(48, false, false), 10000000, 300000, false, tx, 32);
      started = panio_hal_pulse_tx_async(4, 10000000, 0, false, tx, 32, task, &err);
      break;
    case 1:
      started = panio_hal_pulse_rx_async(5, 1000000, true, 12000, 200, rx, 96, &count, task, &err);
      break;
    case 2:
      panio_dshot_encode(panio_dshot_pack(48, false, true), 10000000, 300000, true, tx, 32);
      started = panio_hal_pulse_tx_rx_async(4, 10000000, true, tx, 32, 500, 2, rx, 96, &count, task, &err);
      break;
#elif PANIO_USE_AUDIO
    case 0: {
      panio_audio_cfg_t cfg = {PANIO_AUDIO_PDM_RX, 16000, 1, 4, PANIO_PIN_NONE, 5};
      if (panio_hal_audio_open(0, &cfg) != PANIO_OK) return PANIO_POLL_READY;
      started = panio_hal_audio_read_async(0, samples, 256, task, &err);
      break;
    }
    case 1: {
      panio_hal_audio_close(0);
      panio_audio_cfg_t cfg = {PANIO_AUDIO_I2S_RX, 16000, 2, 4, 5, 18};
      if (panio_hal_audio_open(0, &cfg) != PANIO_OK) return PANIO_POLL_READY;
      started = panio_hal_audio_read_async(0, samples, 256, task, &err);
      break;
    }
    case 2: {
      panio_hal_audio_close(0);
      panio_audio_cfg_t cfg = {PANIO_AUDIO_I2S_TX, 16000, 2, 4, 5, 18};
      if (panio_hal_audio_open(1, &cfg) != PANIO_OK) return PANIO_POLL_READY;
      started = panio_hal_audio_write_async(1, samples, 256, task, &err);
      break;
    }
    case 3:
      panio_hal_audio_close(1);
      return PANIO_POLL_READY;
#else
#error Missing feature
#endif
    default: return PANIO_POLL_READY;
  }
  return started == PANIO_OK ? PANIO_POLL_PENDING : PANIO_POLL_READY;
}

int main(void) {
  static panio_rt_t rt;
  static uint8_t step;
  panio_hal_init();
  panio_rt_init(&rt);
  panio_rt_spawn(&rt, transfer, &step);
  panio_rt_run(&rt);
}
`;

const boards: BoardId[] = [
  "esp32",
  "esp32-s3",
  "esp32-c3",
  "esp32-c6",
  "esp32-c5",
  "pico",
  "pico2",
];
const root = await mkdtemp(join(tmpdir(), "panio-pulse-audio-"));
const defaults = defaultSearch();
const search = { ...defaults, cacheDir: root };
await linkBuildPackages(defaults.cacheDir, root);
const readiness = await doctor({ boards, search });

const strict = new Set<string>();
const spawn = Bun.spawn;
function compileStrict(command: string[], options: object) {
  const file = basename(command[command.indexOf("-c") + 1] ?? "");
  if (!/^(?:app|hal_(?:esp32|rp2)_(?:pulse|audio)|panio_(?:pulse_proto|pdm_cic))\.c$/u.test(file)) {
    return spawn(command, options);
  }
  strict.add(file);
  return spawn([...command, "-Wall", "-Wextra", "-Werror"], options);
}

beforeEach(() => {
  strict.clear();
  spyOn(Bun, "spawn").mockImplementation(compileStrict as typeof Bun.spawn);
});
afterEach(() => {
  spyOn(Bun, "spawn").mockRestore();
});
afterAll(async () => {
  await rm(root, { recursive: true });
});

const symbols = {
  pulse: ["tx_async", "rx_async", "tx_rx_async"],
  audio: ["open", "read_async", "write_async", "close"],
};

async function link(board: BoardId, feature: keyof typeof symbols) {
  const outDir = join(root, board, feature);
  const appSource = join(outDir, "app.c");
  await Bun.write(appSource, APP);
  const features = feature === "pulse" ? { pulse: true } : { audio: true };
  const { elfPath } = await buildFirmware({ board, outDir, appSource, features, search });
  const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
  expect(strict.has("app.c")).toBe(true);
  expect(strict.has(`hal_${getBoard(board).hal}_${feature}.c`)).toBe(true);
  expect(strict.has(feature === "pulse" ? "panio_pulse_proto.c" : "panio_pdm_cic.c")).toBe(true);
  for (const name of symbols[feature]) {
    expect(elf.includes(`panio_hal_${feature}_${name}`)).toBe(true);
  }
  expect(elf.includes("panio_hal_pulse_")).toBe(feature === "pulse");
  expect(elf.includes("panio_hal_audio_")).toBe(feature === "audio");
  expect(elf.includes("panio_pdm_cic_process")).toBe(
    feature === "audio" && board !== "esp32" && board !== "esp32-s3",
  );
}

for (const { board, ready } of readiness.boards) {
  for (const feature of ["pulse", "audio"] as const) {
    test.skipIf(!ready)(
      `${board} links ${feature} firmware with -Werror`,
      async () => {
        await link(board, feature);
      },
      120_000,
    );
  }
}
