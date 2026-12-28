import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import {
  COMMON_FLAGS,
  boardFlags,
  buildFirmware,
  defaultSearch,
  doctor,
  parseElf32,
} from "#builder";

import { linkBuildPackages } from "../link-panio.ts";

const APP = `#include "panio_rt.h"

_Static_assert(PANIO_STEPPER_MAX_SLOTS == 4, "axis count");
static panio_rt_t rt;

static panio_poll_t drive(void *frame, const panio_ctx_t *ctx) {
  static panio_err_t result;
  uint8_t *state = frame;
  if (!*state) {
    if (panio_hal_stepper_configure(3, 4, 5, PANIO_PIN_NONE, true, false) != PANIO_OK)
      return PANIO_POLL_READY;
    panio_hal_stepper_set_enabled(3, true);
    panio_hal_stepper_set_position(3, 120);
    *state = 1;
    if (panio_hal_stepper_move_async(3, -120, 600, 800, ctx->task_id, &result) == PANIO_OK)
      return PANIO_POLL_PENDING;
  }
  if (result != PANIO_OK || panio_hal_stepper_position(3)) panio_hal_stepper_stop(3, false);
  panio_hal_stepper_set_enabled(3, false);
  return PANIO_POLL_READY;
}

int main(void) {
  static uint8_t state;
  panio_hal_init();
  panio_rt_init(&rt);
  panio_rt_spawn(&rt, drive, &state);
  panio_rt_run(&rt);
}
`;

const BOARDS: BoardId[] = [
  "esp32",
  "esp32-s3",
  "esp32-c3",
  "esp32-c6",
  "esp32-c5",
  "pico",
  "pico2",
  "arduino-nano",
  "arduino-micro",
  "arduino-uno-v2",
];
const FEATURES = { stepper: true };
const STRICT = ["-Wall", "-Wextra", "-Werror"];
const workDir = await mkdtemp(join(tmpdir(), "panio-stepper-mcu-"));
const defaults = defaultSearch();
const search = { ...defaults, cacheDir: workDir };
await linkBuildPackages(defaults.cacheDir, workDir);
const report = await doctor({ boards: BOARDS, search });

const spawn = Bun.spawn;
const strictSources = new Set<string>();

function strictCompile(command: string[], options: object) {
  const source = basename(command[command.indexOf("-c") + 1] ?? "");
  if (source.endsWith(".c") && !command.includes("-w")) {
    strictSources.add(source);
    return spawn([...command, ...STRICT], options);
  }
  return spawn(command, options);
}

beforeEach(() => {
  strictSources.clear();
  spyOn(Bun, "spawn").mockImplementation(strictCompile as typeof Bun.spawn);
});

afterEach(() => {
  spyOn(Bun, "spawn").mockRestore();
});

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

// The AVR build plan currently omits features when selecting sources and flags.
async function linkAvr(board: BoardId, appSource: string, outDir: string) {
  const gcc = report.toolchains.find(({ id }) => id === "avr-gcc")?.installed;
  if (!gcc) throw new Error("Missing avr-gcc");
  const { cpu, defines, link } = boardFlags(getBoard(board), FEATURES);
  const runtime = join(import.meta.dir, "../../runtime");
  const elfPath = join(outDir, `${board}.elf`);
  const result = Bun.spawnSync([
    join(gcc.root, "bin/avr-gcc"),
    ...COMMON_FLAGS,
    ...STRICT,
    ...cpu,
    ...defines,
    ...link,
    `-I${runtime}/include`,
    `-I${runtime}/rt`,
    `-I${runtime}/motion`,
    appSource,
    join(runtime, "rt/panio_rt.c"),
    join(runtime, "rt/panio_heap.c"),
    join(runtime, "hal-avr/hal_avr.c"),
    join(runtime, "motion/panio_stepper_ramp.c"),
    join(runtime, "hal-avr/hal_avr_stepper.c"),
    "-lm",
    "-o",
    elfPath,
  ]);
  if (!result.success) throw new Error(result.stderr.toString());
  return { elfPath, ...parseElf32(await Bun.file(elfPath).bytes(), "avr") };
}

async function linkFirmware(board: BoardId) {
  const outDir = join(workDir, board);
  const appSource = join(outDir, "app.c");
  await Bun.write(appSource, APP);
  if (getBoard(board).hal === "avr") return linkAvr(board, appSource, outDir);
  const image = await buildFirmware({ board, appSource, outDir, features: FEATURES, search });
  expect(strictSources).toContain(`hal_${getBoard(board).hal}_stepper.c`);
  expect(strictSources).toContain("panio_stepper_ramp.c");
  expect(strictSources).toContain("app.c");
  return image;
}

for (const { board, ready } of report.boards) {
  test.skipIf(!ready)(
    `${board} links the stepper HAL and ramp with -Werror`,
    async () => {
      const { elfPath, flashBytes, sramBytes } = await linkFirmware(board);
      const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
      expect(elf.includes("panio_hal_stepper_move_async")).toBe(true);
      expect(elf.includes("panio_stepper_ramp_step")).toBe(true);
      expect(flashBytes).toBeLessThan(getBoard(board).flashBytes);
      expect(sramBytes).toBeLessThan(getBoard(board).sramBytes);
    },
    120_000,
  );
}
