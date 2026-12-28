import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type BoardId, getBoard } from "#boards";
import {
  type BuildFeatures,
  type BuildResult,
  buildFirmware,
  defaultSearch,
  doctor,
  parseElf32,
} from "#builder";

import { linkBuildPackages } from "../link-panio.ts";

const APP = `#include "panio_rt.h"

static panio_rt_t rt;

#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
static const panio_cam_cfg_t config = {
  .xclk = 15, .siod = 4, .sioc = 5, .vsync = 6, .href = 7, .pclk = 13,
  .pwdn = PANIO_PIN_NONE, .reset = PANIO_PIN_NONE,
  .data = {11, 9, 8, 10, 12, 18, 17, 16},
  .width = 320, .height = 240, .format = PANIO_CAM_FMT_JPEG,
  .jpeg_quality = 12, .xclk_hz = 20000000,
#if defined(PANIO_USE_PSRAM) && PANIO_USE_PSRAM
  .use_psram = true,
#endif
};

static panio_poll_t capture(void *frame, const panio_ctx_t *ctx) {
  static uint8_t jpeg[8192];
  static size_t len;
  static uint16_t w, h;
  static panio_err_t err;
  uint8_t *step = frame;
  if ((*step)++ == 0) {
    if (panio_hal_camera_init(&config) != PANIO_OK) return PANIO_POLL_READY;
    panio_hal_camera_set_control(0, 1);
    panio_hal_camera_capture_async(jpeg, sizeof jpeg, &len, &w, &h, ctx->task_id, &err);
    return PANIO_POLL_PENDING;
  }
  panio_hal_camera_deinit();
  return PANIO_POLL_READY;
}
#endif

int main(void) {
  panio_hal_init();
  panio_rt_init(&rt);
#if defined(PANIO_USE_PSRAM) && PANIO_USE_PSRAM
  uint8_t *buffer = panio_hal_psram_alloc(65536);
  if (buffer != NULL) buffer[0] = (uint8_t)panio_hal_psram_free_bytes();
  panio_hal_psram_free(buffer);
#endif
#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
  static uint8_t step;
  panio_rt_spawn(&rt, capture, &step);
#endif
  panio_rt_run(&rt);
}
`;

const STRICT_FLAGS = ["-Wall", "-Wextra", "-Werror"];
const STRICT_FILES = /^(?:app|hal_esp32(?:_camera|_psram)?)\.c$/u;
const CACHE_FIX = "-mfix-esp32-psram-cache-issue";
const DRIVER = "esp_camera_init";
const XCLK = "camera_enable_out_clock";
const OCTAL = "esp_psram_impl_octal";
const PSRAM_INIT = ["esp_psram_init", "esp_psram_extram_add_to_heap_allocator"];
const EARLY_INIT = ["esp_system_init_fn_panio_psram_hw", "esp_system_init_fn_panio_psram_heap"];
const QUAD_INIT = [...PSRAM_INIT, ...EARLY_INIT];

const workDir = await mkdtemp(path.join(tmpdir(), "panio-camera-mcu-"));
const defaults = defaultSearch();
const search = { ...defaults, cacheDir: workDir };
await linkBuildPackages(defaults.cacheDir, workDir);

interface FirmwareCase {
  readonly name: string;
  readonly board: BoardId;
  readonly features: BuildFeatures;
  readonly variant: "dio_opi" | "dio_qspi";
  readonly strict: readonly string[];
  readonly present: readonly string[];
  readonly absent: readonly string[];
}

const CASES: readonly FirmwareCase[] = [
  {
    name: "octal PSRAM and camera",
    board: "esp32-s3-n16r8",
    features: { psram: true, camera: true },
    variant: "dio_opi",
    strict: ["app.c", "hal_esp32_camera.c", "hal_esp32_psram.c"],
    present: [...PSRAM_INIT, DRIVER],
    absent: [XCLK, ...EARLY_INIT],
  },
  {
    name: "octal PSRAM alone",
    board: "esp32-s3-n16r8",
    features: { psram: true },
    variant: "dio_opi",
    strict: ["app.c", "hal_esp32_psram.c"],
    present: PSRAM_INIT,
    absent: ["esp_camera_", "panio_hal_camera_", "SCCB_", ...EARLY_INIT],
  },
  {
    name: "camera without PSRAM on a board that has it",
    board: "esp32-s3-n16r8",
    features: { camera: true },
    variant: "dio_qspi",
    strict: ["app.c", "hal_esp32_camera.c"],
    present: [DRIVER],
    absent: [XCLK, "panio_hal_psram_", ...EARLY_INIT],
  },
  {
    name: "camera in internal RAM",
    board: "esp32-s3",
    features: { camera: true },
    variant: "dio_qspi",
    strict: ["app.c", "hal_esp32_camera.c"],
    present: [DRIVER],
    absent: [XCLK, "panio_hal_psram_", ...EARLY_INIT],
  },
  {
    name: "quad PSRAM on the S3",
    board: "esp32-s3-supermini",
    features: { psram: true },
    variant: "dio_qspi",
    strict: ["app.c", "hal_esp32_psram.c"],
    present: QUAD_INIT,
    absent: ["esp_camera_"],
  },
  {
    name: "camera clocked by LEDC",
    board: "esp32",
    features: { camera: true },
    variant: "dio_qspi",
    strict: ["app.c", "hal_esp32_camera.c"],
    present: [DRIVER, XCLK, "panio_esp32_ledc_reserve", "panio_esp32_ledc_release"],
    absent: ["panio_hal_psram_", ...EARLY_INIT],
  },
  {
    name: "camera and quad PSRAM",
    board: "esp32",
    features: { psram: true, camera: true },
    variant: "dio_qspi",
    strict: ["app.c", "hal_esp32_camera.c", "hal_esp32_psram.c"],
    present: [DRIVER, XCLK, ...QUAD_INIT],
    absent: [],
  },
  {
    name: "quad PSRAM",
    board: "m5stickc-plus2",
    features: { psram: true },
    variant: "dio_qspi",
    strict: ["app.c", "hal_esp32_psram.c"],
    present: QUAD_INIT,
    absent: ["esp_camera_"],
  },
];

const readiness = await doctor({ boards: [...new Set(CASES.map(({ board }) => board))], search });
const readyBoards = readiness.boards.filter(({ ready }) => ready).map(({ board }) => board);
const ready = CASES.filter(({ board }) => readyBoards.includes(board));

const commands: string[][] = [];
const strictFiles = new Set<string>();
const spawn = Bun.spawn;

/** Compiles the application and the HAL files under test with the strict flags as well. */
function spawnStrictly(command: string[], options: object) {
  commands.push(command);
  const source = path.basename(command[command.indexOf("-c") + 1] ?? "");
  if (!STRICT_FILES.test(source)) return spawn(command, options);
  strictFiles.add(source);
  return spawn([...command, ...STRICT_FLAGS], options);
}

beforeEach(() => {
  commands.length = 0;
  strictFiles.clear();
  spyOn(Bun, "spawn").mockImplementation(spawnStrictly as typeof Bun.spawn);
});

afterEach(() => {
  spyOn(Bun, "spawn").mockRestore();
});

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

async function build(board: BoardId, features: BuildFeatures): Promise<BuildResult> {
  const outDir = path.join(workDir, board, Object.keys(features).join("-") || "plain");
  const appSource = path.join(outDir, "app.c");
  await Bun.write(appSource, APP);
  return buildFirmware({ board, appSource, outDir, features, search });
}

/** SDK variants named by the include and library directories of all compiler calls. */
function usedVariants(): string[] {
  const variant = /(?<=\/)(?:dio|qio|opi)_(?:qspi|opi)\b/u;
  return [...new Set(commands.flat().flatMap((flag) => variant.exec(flag) ?? []))];
}

test.skipIf(ready.length === 0).each(ready)(
  "$board links $name",
  async ({ board, features, variant, strict, present, absent }) => {
    const { mcu, arch, flashBytes, sramBytes } = getBoard(board);
    const result = await build(board, features);
    const elf = Buffer.from(await Bun.file(result.elfPath).arrayBuffer());

    expect([...strictFiles].toSorted()).toEqual([...strict, "hal_esp32.c"].toSorted());
    expect(usedVariants()).toEqual([variant]);
    expect(present.filter((symbol) => !elf.includes(symbol))).toEqual([]);
    expect(absent.filter((symbol) => elf.includes(symbol))).toEqual([]);
    expect(elf.includes(OCTAL)).toBe(variant === "dio_opi");

    const needsFix = mcu === "esp32" && features.psram === true;
    const compiles = commands.filter((command) => command.includes("-c"));
    expect(compiles.every((command) => command.includes(CACHE_FIX) === needsFix)).toBe(true);

    expect(parseElf32(new Uint8Array(elf), arch).entry).toBeGreaterThan(0);
    expect(result.flashBytes).toBeLessThan(flashBytes);
    expect(result.sramBytes).toBeLessThan(sramBytes);
  },
  120_000,
);

test.skipIf(!readyBoards.includes("esp32-s3-supermini"))(
  "quad PSRAM starts even when the application never calls the allocator",
  async () => {
    const board = "esp32-s3-supermini";
    const outDir = path.join(workDir, board, "init");
    const appSource = path.join(outDir, "app.c");
    await Bun.write(appSource, '#include "panio_hal.h"\nint main(void) { panio_hal_init(); }\n');
    const features = { psram: true };
    const { elfPath } = await buildFirmware({ board, appSource, outDir, features, search });
    const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
    expect(elf.includes("panio_hal_psram_alloc")).toBe(false);
    expect(QUAD_INIT.filter((symbol) => !elf.includes(symbol))).toEqual([]);
  },
  120_000,
);

test.skipIf(!readyBoards.includes("esp32-s3-n16r8"))(
  "PSRAM keeps its own cached HAL archive and leaves plain firmware on the quad SDK",
  async () => {
    const plain = await build("esp32-s3-n16r8", {});
    expect(usedVariants()).toEqual(["dio_qspi"]);
    const octal = await build("esp32-s3-n16r8", { psram: true });
    expect(octal.halArchive).not.toBe(plain.halArchive);
    expect((await build("esp32-s3-n16r8", {})).halCacheHit).toBe(true);
  },
  120_000,
);
