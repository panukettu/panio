import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Result, SdConfig, SdError } from "@0xp/panio/hal";

import { type BoardId, getBoard } from "#boards";
import { buildFirmware, defaultSearch, doctor } from "#builder";

import { VirtualSdCard } from "../../packages/hal-sim/src/sd.ts";
import { linkBuildPackages } from "../link-panio.ts";

const app = (config: string): string => `#include "panio_rt.h"

static panio_rt_t rt;
static const panio_sd_cfg_t config = {${config}};

static panio_poll_t card_task(void *frame, const panio_ctx_t *ctx) {
  static panio_sd_fs_err_t err;
  static uint8_t data[64];
  static uint32_t size;
  static size_t len;
  static bool is_dir;
  uint8_t *step = frame;
  if (err != PANIO_SD_OK_ERR) return PANIO_POLL_READY;
  switch ((*step)++) {
    case 0: panio_hal_sd_mount_async(&config, ctx->task_id, &err); break;
    case 1: panio_hal_sd_mkdir_async("logs", ctx->task_id, &err); break;
    case 2: panio_hal_sd_write_async("logs/a.txt", data, 64, true, ctx->task_id, &err); break;
    case 3: panio_hal_sd_stat_async("logs/a.txt", &size, &is_dir, ctx->task_id, &err); break;
    case 4: panio_hal_sd_read_async("logs/a.txt", 8, data, 64, &len, ctx->task_id, &err); break;
    case 5: panio_hal_sd_remove_async("logs/a.txt", ctx->task_id, &err); break;
    default:
      if (panio_hal_sd_is_mounted()) panio_hal_sd_unmount();
      return PANIO_POLL_READY;
  }
  return PANIO_POLL_PENDING;
}

int main(void) {
  static uint8_t step;
  panio_hal_init();
  panio_rt_init(&rt);
  panio_rt_spawn(&rt, card_task, &step);
  panio_rt_run(&rt);
}
`;

const SDMMC = ".sdmmc = true, .cmd = 38, .clk = 39, .d0 = 40, .freq_hz = 40000000";
const sdspi = (sck: number, mosi: number, miso: number, cs: number): string =>
  `.sck = ${sck}, .mosi = ${mosi}, .miso = ${miso}, .cs = ${cs}, .freq_hz = 20000000`;

const CONFIGS: Partial<Record<BoardId, readonly string[]>> = {
  "esp32-s3-n16r8": [SDMMC, sdspi(12, 11, 13, 10)],
  "esp32-c6": [sdspi(6, 7, 2, 10)],
  esp32: [sdspi(18, 23, 19, 5)],
  pico: [sdspi(18, 19, 16, 17)],
  pico2: [sdspi(18, 19, 16, 17)],
};

const SDSPI_MOUNT = "esp_vfs_fat_sdspi_mount";
const SDMMC_MOUNT = "esp_vfs_fat_sdmmc_mount";
const PORTABLE_DRIVER = "panio_sd_spi_init";
const DRIVERS: Partial<Record<BoardId, readonly string[]>> = {
  "esp32-s3-n16r8": [SDSPI_MOUNT, SDMMC_MOUNT],
  "esp32-c6": [SDSPI_MOUNT],
  esp32: [SDSPI_MOUNT, SDMMC_MOUNT],
  pico: [PORTABLE_DRIVER],
  pico2: [PORTABLE_DRIVER],
};

const STRICT_FLAGS = ["-Wall", "-Wextra", "-Werror"];
const STRICT_FILES = /^(?:app|hal_\w+_sd|panio_sd_spi)\.c$/u;

const workDir = await mkdtemp(path.join(tmpdir(), "panio-sd-mcu-"));
const defaults = defaultSearch();
const search = { ...defaults, cacheDir: workDir };
await linkBuildPackages(defaults.cacheDir, workDir);
const boards = Object.keys(CONFIGS) as BoardId[];
const readiness = await doctor({ boards, search });
const readyBoards = readiness.boards.filter(({ ready }) => ready).map(({ board }) => board);
const picoSdk = readiness.sdks.find(({ id }) => id === "pico-sdk")?.installed?.root;

const strictFiles = new Set<string>();
const spawn = Bun.spawn;

/** Every build compiles the SD sources with the real flags plus the strict ones. */
function spawnStrictly(command: string[], options: object) {
  const source = path.basename(command[command.indexOf("-c") + 1] ?? "");
  const isStrict = STRICT_FILES.test(source);
  if (isStrict) strictFiles.add(source);
  return spawn(isStrict ? [...command, ...STRICT_FLAGS] : command, options);
}

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

describe("firmware", () => {
  beforeEach(() => {
    strictFiles.clear();
    spyOn(Bun, "spawn").mockImplementation(spawnStrictly as typeof Bun.spawn);
  });

  afterEach(() => {
    spyOn(Bun, "spawn").mockRestore();
  });

  test.skipIf(readyBoards.length === 0).each(readyBoards)(
    "%s links the card drivers and FatFs",
    async (board) => {
      const { hal, flashBytes, sramBytes } = getBoard(board);
      for (const [index, config] of (CONFIGS[board] ?? []).entries()) {
        const outDir = path.join(workDir, `${board}-${index}`);
        const appSource = path.join(outDir, "app.c");
        await Bun.write(appSource, app(config));
        const features = { sd: true };
        const firmware = await buildFirmware({ board, appSource, outDir, features, search });
        expect(firmware.flashBytes).toBeLessThan(flashBytes);
        expect(firmware.sramBytes).toBeLessThan(sramBytes);
        const elf = Buffer.from(await Bun.file(firmware.elfPath).arrayBuffer());
        expect(elf.includes("f_mount")).toBe(true);
        const linked = [SDSPI_MOUNT, SDMMC_MOUNT, PORTABLE_DRIVER].filter((name) =>
          elf.includes(name),
        );
        expect(linked).toEqual([...(DRIVERS[board] ?? [])]);
      }
      expect([...strictFiles].toSorted()).toEqual(["app.c", `hal_${hal}_sd.c`, "panio_sd_spi.c"]);
    },
    120_000,
  );
});

/* ---- hal_rp2_sd.c on a computer: FatFs of the Pico SDK over a FAT12 volume in memory ---- */

const RUNTIME = path.join(import.meta.dir, "..", "..", "runtime");
const CLUSTER = 512;
const CLUSTERS = 94;

const FAKE_SDK = {
  "hardware/pio.h": `#pragma once
typedef unsigned int uint;
typedef struct { int unused; } pio_program_t;
typedef void *PIO;
`,
  "hardware/dma.h": `#pragma once
#define NUM_DMA_CHANNELS 12
typedef struct {
  struct { uintptr_t read_addr; } ch[NUM_DMA_CHANNELS];
  struct { uint32_t inte; } irq_ctrl[2];
} dma_hw_t;
extern dma_hw_t *dma_hw;
`,
  "hardware/gpio.h": `#pragma once
#define NUM_BANK0_GPIOS 30
enum { GPIO_OUT = 1, GPIO_FUNC_SPI = 1 };
void gpio_put(uint pin, bool level);
void gpio_set_dir(uint pin, bool out);
void gpio_set_function(uint pin, int function);
`,
  "hardware/spi.h": `#pragma once
#define SPI_SSPCR1_SSE_BITS 2u
#define SPI_INSTANCE(n) (&spi_blocks[n])
#define hw_set_bits(reg, bits) (*(reg) |= (bits))
#define hw_clear_bits(reg, bits) (*(reg) &= ~(bits))
#define tight_loop_contents()
enum { SPI_CPOL_0, SPI_CPHA_0, SPI_MSB_FIRST };
typedef struct { uint32_t cr0, cr1, dr, cpsr; } spi_hw_t;
typedef spi_hw_t spi_inst_t;
extern spi_hw_t spi_blocks[2];
static inline spi_hw_t *spi_get_hw(spi_inst_t *spi) { return spi; }
uint spi_init(spi_inst_t *spi, uint hz);
uint spi_set_baudrate(spi_inst_t *spi, uint hz);
void spi_set_format(spi_inst_t *spi, uint bits, int cpol, int cpha, int order);
int spi_write_read_blocking(spi_inst_t *spi, const uint8_t *tx, uint8_t *rx, size_t len);
int spi_write_blocking(spi_inst_t *spi, const uint8_t *tx, size_t len);
int spi_read_blocking(spi_inst_t *spi, uint8_t fill, uint8_t *rx, size_t len);
`,
};

/* Each input line is an operation, its path in hex and a number. Each output line is its result. */
const HARNESS = `#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "hal_rp2_internal.h"
#include "hardware/dma.h"
#include "hardware/gpio.h"
#include "hardware/spi.h"
#include "panio_sd_spi.h"

enum { SECTORS = 34 + ${CLUSTERS}, CS = 17, OTHER_CR0 = 0x1234, OTHER_CPSR = 56 };

static uint8_t disk[SECTORS][512];
static bool present = true, cs_level = true;
static unsigned wakes;
static dma_hw_t dma;
dma_hw_t *dma_hw = &dma;
spi_hw_t spi_blocks[2];

void gpio_put(uint pin, bool level) { if (pin == CS) cs_level = level; }
void gpio_set_dir(uint pin, bool out) { assert(pin != CS || !out || cs_level); }
void gpio_set_function(uint pin, int function) { (void)pin, (void)function; }
void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  assert(mode == PANIO_GPIO_INPUT && (pin != CS || pull == PANIO_GPIO_PULL_UP));
  gpio_put(pin, false);
}
uint32_t panio_hal_now_ms(void) { return 0; }
bool panio_rt_isr_push(panio_isr_event_t event) {
  assert(event.type == PANIO_EVENT_TASK_WAKE && event.id == 3);
  return ++wakes > 0;
}

uint spi_init(spi_inst_t *spi, uint hz) { return spi->cr1 = SPI_SSPCR1_SSE_BITS, hz; }
uint spi_set_baudrate(spi_inst_t *spi, uint hz) { return spi->cpsr = hz; }
void spi_set_format(spi_inst_t *spi, uint bits, int cpol, int cpha, int order) {
  assert(bits == 8 && cpol == SPI_CPOL_0 && cpha == SPI_CPHA_0 && order == SPI_MSB_FIRST);
  spi->cr0 = 7;
}
int spi_write_read_blocking(spi_inst_t *spi, const uint8_t *tx, uint8_t *rx, size_t len) {
  return (void)spi, memcpy(rx, tx, len), (int)len;
}
int spi_write_blocking(spi_inst_t *spi, const uint8_t *tx, size_t len) {
  return (void)spi, (void)tx, (int)len;
}
int spi_read_blocking(spi_inst_t *spi, uint8_t fill, uint8_t *rx, size_t len) {
  return (void)spi, memset(rx, fill, len), (int)len;
}

static panio_sd_err_t access_card(const panio_sd_spi_t *sd) {
  assert(spi_blocks[0].cr0 == 7);
  if (!sd->initialized) return PANIO_SD_ERR_INVALID;
  return present ? PANIO_SD_OK : PANIO_SD_ERR_TIMEOUT;
}
panio_sd_err_t panio_sd_spi_init(panio_sd_spi_t *sd, const panio_sd_spi_io_t *io, uint32_t hz) {
  assert(hz == 20000000);
  *sd = (panio_sd_spi_t){.io = *io, .initialized = present};
  io->set_freq_hz(io->ctx, hz);
  return present ? PANIO_SD_OK : PANIO_SD_ERR_NO_CARD;
}
void panio_sd_spi_deinit(panio_sd_spi_t *sd) { *sd = (panio_sd_spi_t){0}; }
panio_sd_err_t panio_sd_spi_sync(panio_sd_spi_t *sd) { return access_card(sd); }
panio_sd_err_t panio_sd_spi_read_blocks(panio_sd_spi_t *sd, uint32_t lba, uint8_t *buf,
                                        uint32_t count) {
  assert(lba + count <= SECTORS);
  panio_sd_err_t err = access_card(sd);
  if (!err) memcpy(buf, disk[lba], count * 512);
  return err;
}
panio_sd_err_t panio_sd_spi_write_blocks(panio_sd_spi_t *sd, uint32_t lba, const uint8_t *buf,
                                         uint32_t count) {
  assert(lba + count <= SECTORS);
  panio_sd_err_t err = access_card(sd);
  if (!err) memcpy(disk[lba], buf, count * 512);
  return err;
}

static void format(void) {
  static const uint8_t boot[] = {0xeb, 0x3c, 0x90, 'M', 'S', 'D', 'O', 'S', '5', '.', '0',
                                 0, 2, 1, 1, 0, 1, 0, 2, SECTORS, 0, 0xf8, 1, 0};
  memcpy(disk[0], boot, sizeof boot);
  memcpy(&disk[0][510], "\\x55\\xaa", 2);
  memcpy(disk[1], "\\xf8\\xff\\xff", 3);
}

static panio_sd_fs_err_t err;
static uint32_t size;
static size_t len;
static bool is_dir;
static uint8_t data[65536];

static panio_err_t mount(bool sdmmc) {
  const panio_sd_cfg_t config = {
      .sdmmc = sdmmc, .sck = 18, .mosi = 19, .miso = 16, .cs = CS, .freq_hz = 20000000};
  return panio_hal_sd_mount_async(&config, 3, &err);
}

static panio_err_t perform(const char *op, const char *path, unsigned number) {
  switch (op[0]) {
    case 'm': return mount(number);
    case 'w': return panio_hal_sd_write_async(path, data, number, false, 3, &err);
    case 'a': return panio_hal_sd_write_async(path, data, number, true, 3, &err);
    case 'r': return panio_hal_sd_read_async(path, number, data + 32768, 32768, &len, 3, &err);
    case 's': return panio_hal_sd_stat_async(path, &size, &is_dir, 3, &err);
    case 'd': return panio_hal_sd_remove_async(path, 3, &err);
    case 'k': return panio_hal_sd_mkdir_async(path, 3, &err);
    default: return PANIO_ERR_INVALID;
  }
}

static void report(char op) {
  unsigned sum = 0;
  for (size_t i = 0; i < len; i++) sum = (sum * 31 + data[32768 + i]) % 65521;
  printf("%d", err);
  if (op == 'r' && !err) printf(" %zu %u", len, sum);
  if (op == 's' && !err) printf(" %u %d", (unsigned)size, is_dir);
  printf("\\n");
}

int main(void) {
  char op[2], hex[1024], path[512];
  unsigned number, done = 0;
  for (size_t i = 0; i < 32768; i++) data[i] = (uint8_t)(i * 7);
  format();
  spi_blocks[0] = (spi_hw_t){OTHER_CR0, SPI_SSPCR1_SSE_BITS, 0, OTHER_CPSR};
  while (scanf("%1s =%1023[0-9a-f] %u", op, hex, &number) == 3) {
    size_t used = 0;
    for (; hex[2 * used + 2]; used++) assert(sscanf(&hex[2 * used + 2], "%2hhx", (unsigned char *)&path[used]) == 1);
    path[used] = 0;
    if (op[0] == 'p') present = number;
    else if (op[0] == 'u') panio_hal_sd_unmount();
    else {
      assert(perform(op, path, number) == PANIO_OK && wakes == ++done);
      report(op[0]);
    }
    assert(spi_blocks[0].cr0 == OTHER_CR0 && spi_blocks[0].cpsr == OTHER_CPSR && cs_level);
  }
}
`;

const ERRORS: readonly (SdError | "ok")[] = [
  "ok",
  "no_card",
  "not_mounted",
  "not_found",
  "exists",
  "no_space",
  "buffer_overflow",
  "io_error",
  "invalid",
];

type Operation = "m" | "u" | "p" | "w" | "a" | "r" | "s" | "d" | "k";
type Step = readonly [operation: Operation, path?: string, number?: number];

const BAD_PATHS = ["", "/", "..", "a/../b", "./a", "a/.. /b", "..\\a", "a\nb", "0:/a", "a?"];

const SCRIPT: readonly Step[] = [
  ["w", "early", 1],
  ["p", "", 0],
  ["m"],
  ["p", "", 1],
  ["m"],
  ["w", "dir/a.txt", 5],
  ["k", "dir/sub"],
  ["k", "/dir"],
  ["k", "dir/"],
  ["k", "dir/sub"],
  ["w", "//dir//a.txt", 1000],
  ["a", "DIR/A.TXT", 700],
  ["s", "dir/a.txt"],
  ["r", "dir/a.txt", 0],
  ["r", "dir/a.txt", 999],
  ["r", "dir/a.txt", 1700],
  ["r", "dir/a.txt", 0xff_ff_ff_ff],
  ["w", "dir/a.txt", 3],
  ["r", "dir/a.txt.", 0],
  ["w", "dir/a.txt/b", 1],
  ["r", "dir/a.txt/b", 0],
  ["k", "dir/a.txt"],
  ["s", "dir"],
  ["r", "dir", 0],
  ["w", "dir", 1],
  ["a", "dir", 1],
  ["d", "dir"],
  ["d", "dir/sub"],
  ["d", "dir/sub"],
  ["d", "dir/a.txt"],
  ["d", "dir"],
  ["d", "none/a"],
  ["w", "a long näme with ünicode.jpeg", 9],
  ["r", "A LONG NÄME WITH ÜNICODE.JPEG", 2],
  ["d", "a long näme with ünicode.jpeg"],
  ["w", "x".repeat(247), 4],
  ["d", "x".repeat(247)],
  ["w", "x".repeat(248), 4],
  ...BAD_PATHS.flatMap((bad): Step[] => [
    ["w", bad, 1],
    ["r", bad, 0],
    ["s", bad],
    ["k", bad],
    ["d", bad],
  ]),
  ["w", "big", 60 * CLUSTER],
  ["w", "more", 60 * CLUSTER],
  ["s", "more"],
  ["r", "more", 0],
  ["a", "more", 1],
  ["k", "full"],
  ["d", "more"],
  ["a", "big", 10 * CLUSTER],
  ["r", "big", 50 * CLUSTER],
  ["u"],
  ["s", "big"],
  ["m"],
  ["s", "big"],
  ["p", "", 0],
  ["w", "gone", 600],
  ["p", "", 1],
  ["s", "big"],
  ["m"],
  ["s", "big"],
];

/** The directory has room for 14 short names besides its dot entries and then needs a cluster. */
const FULL_DIRECTORY: readonly Step[] = [
  ["m"],
  ["k", "D"],
  ...Array.from({ length: 14 }, (_, index): Step => ["w", `D/A${index}`, 0]),
  ["w", "BIG", (CLUSTERS - 1) * CLUSTER],
  ["w", "D/NEW", 1],
  ["s", "D/NEW"],
];

const pattern = (length: number): Uint8Array =>
  Uint8Array.from({ length }, (_, index) => index * 7);
const checksum = (bytes: Uint8Array): number =>
  bytes.reduce((sum, byte) => (sum * 31 + byte) % 65_521, 0);
const status = (result: Result<unknown, SdError>): number =>
  ERRORS.indexOf(result.ok ? "ok" : result.error);

async function simulate(card: VirtualSdCard, [operation, file = "", number = 0]: Step) {
  const config = { sdmmc: false } as SdConfig;
  switch (operation) {
    case "p":
      return card.setCardPresent(number === 1);
    case "u":
      return card.unmount();
    case "m":
      return `${status(await card.mount(config))}`;
    case "k":
      return `${status(await card.mkdir(file))}`;
    case "d":
      return `${status(await card.remove(file))}`;
    case "s": {
      const result = await card.stat(file);
      return result.ok
        ? `0 ${result.value.size} ${Number(result.value.isDir)}`
        : `${status(result)}`;
    }
    case "r": {
      const into = new Uint8Array(32_768);
      const result = await card.read(file, number, into);
      return result.ok
        ? `0 ${result.value} ${checksum(into.subarray(0, result.value))}`
        : `${status(result)}`;
    }
    default:
      return `${status(await card.write(file, pattern(number), operation === "a"))}`;
  }
}

async function buildHarness(sdk: string): Promise<string> {
  const dir = path.join(workDir, "host");
  const source = path.join(sdk, "lib/tinyusb/lib/fatfs/source");
  await Bun.write(path.join(dir, "harness.c"), HARNESS);
  for (const [file, text] of Object.entries(FAKE_SDK)) await Bun.write(path.join(dir, file), text);
  for (const file of ["ff.c", "ff.h", "ffunicode.c", "diskio.h"]) {
    await copyFile(path.join(source, file), path.join(dir, file));
  }
  const flags = ["-std=c11", "-O1", "-g", "-fsanitize=address,undefined"];
  const includes = [dir, ...["hal-rp2", "sd", "include"].map((name) => path.join(RUNTIME, name))];
  const binary = path.join(dir, "harness");
  const hal = path.join(RUNTIME, "hal-rp2", "hal_rp2_sd.c");
  const sources = [
    hal,
    ...["harness.c", "ff.c", "ffunicode.c"].map((name) => path.join(dir, name)),
  ];
  const { exitCode, stderr } = Bun.spawnSync([
    "cc",
    ...flags,
    "-fno-sanitize-recover=all",
    "-DPANIO_USE_SD=1",
    ...includes.map((include) => `-I${include}`),
    ...sources,
    "-o",
    binary,
  ]);
  expect(stderr.toString()).toBe("");
  expect(exitCode).toBe(0);
  return binary;
}

function runHarness(binary: string, script: readonly Step[]): string[] {
  const lines = script.map(
    ([operation, file = "", number = 0]) =>
      `${operation} =00${Buffer.from(file).toString("hex")} ${number}`,
  );
  const { stdout, stderr } = Bun.spawnSync([binary], { stdin: Buffer.from(lines.join("\n")) });
  expect(stderr.toString()).toBe("");
  return stdout.toString().trim().split("\n");
}

test.skipIf(picoSdk === undefined)(
  "the RP2 HAL and VirtualSdCard agree on every result",
  async () => {
    const card = new VirtualSdCard();
    card.setCapacityBytes(CLUSTERS * CLUSTER);
    const simulated: string[] = [];
    const operations = SCRIPT.filter(([operation]) => operation !== "p" && operation !== "u");
    for (const step of SCRIPT) {
      const line = await simulate(card, step);
      if (typeof line === "string") simulated.push(line);
    }
    const binary = await buildHarness(picoSdk ?? "");
    const label = (line: string, index: number) => `${operations[index]?.join(" ")} -> ${line}`;
    expect(runHarness(binary, SCRIPT).map(label)).toEqual(simulated.map(label));
    expect(runHarness(binary, [["m", "", 1]])).toEqual([`${ERRORS.indexOf("invalid")}`]);
    expect(runHarness(binary, FULL_DIRECTORY).slice(-3)).toEqual(
      ["ok", "no_space", "not_found"].map(
        (name) => `${ERRORS.findIndex((error) => error === name)}`,
      ),
    );
  },
  60_000,
);
