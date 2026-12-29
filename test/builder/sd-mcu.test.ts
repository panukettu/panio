import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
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

/* ---- hal_rp2_sd.c on a computer: its driver and FatFs over an SPI card with a FAT12 volume ---- */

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
typedef unsigned int uint;
#define NUM_BANK0_GPIOS 30
enum { GPIO_OUT = 1, GPIO_FUNC_SPI = 1 };
void gpio_put(uint pin, bool level);
void gpio_set_dir(uint pin, bool out);
void gpio_set_function(uint pin, int function);
`,
  "hardware/spi.h": `#pragma once
typedef unsigned int uint;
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
#include "ff.h"
#include "hal_rp2_internal.h"
#include "hardware/dma.h"
#include "hardware/gpio.h"
#include "hardware/spi.h"
#include "panio_sd_spi.h"

enum { SECTORS = 34 + ${CLUSTERS}, CS = 17, OTHER_CR0 = 0x1234, OTHER_CPSR = 56 };

static uint8_t disk[SECTORS][512];
static bool present = true, supported = true, cs_level = true;
static unsigned long wire, pull_at = -1ul, flip_at = -1ul; /* in bytes on the bus */
static struct {
  uint8_t cmd[6], reply[520], packet[514];
  size_t cmd_len, sent, queued, received;
  uint32_t lba;
  unsigned stream;
  bool writing, crc_on;
} card;
static unsigned wakes;
static dma_hw_t dma;
dma_hw_t *dma_hw = &dma;
spi_hw_t spi_blocks[2];

static void queue(uint8_t byte) { card.reply[card.queued++] = byte; }
static void queue_data(const uint8_t *bytes, size_t len) {
  uint16_t crc = card.crc_on ? panio_sd_crc16_ccitt(bytes, len) : 0xffff;
  queue(0xfe);
  for (size_t i = 0; i < len; i++) queue(bytes[i]);
  queue(crc >> 8), queue((uint8_t)crc);
}
static void run_command(void) {
  static const uint8_t csd[16] = {0x40};
  const uint8_t *cmd = card.cmd;
  card.cmd_len = 0;
  queue(0xff);
  switch (cmd[0] & 63) {
    case 0: card.crc_on = false, queue(1); break;
    case 8: queue(1), queue(0), queue(0), queue(1), queue(supported ? 0xaa : 0xab); break;
    case 9: queue(0), queue_data(csd, sizeof csd); break;
    case 13: queue(0), queue(0); break;
    case 17:
    case 24:
      card.stream = cmd[0] & 63;
      card.lba = (uint32_t)cmd[1] << 24 | cmd[2] << 16 | cmd[3] << 8 | cmd[4];
      assert(card.lba < SECTORS);
      queue(0);
      break;
    case 41:
    case 55: queue(0); break;
    case 58: queue(0), queue(0xc0), queue(0xff), queue(0x80), queue(0); break;
    case 59: card.crc_on = cmd[4], queue(0); break;
    default: queue(4);
  }
}
static void receive(uint8_t byte) {
  card.packet[card.received++] = byte;
  if (card.received < sizeof card.packet) return;
  memcpy(disk[card.lba], card.packet, 512);
  card.writing = false;
  queue(0xe5), queue(0), queue(0);
}
static uint8_t answer(uint8_t byte) {
  if (card.sent < card.queued) return card.reply[card.sent++];
  card.sent = card.queued = 0;
  if (card.writing) receive(byte);
  else if (card.cmd_len || (byte & 0xc0) == 0x40) {
    card.cmd[card.cmd_len++] = byte;
    if (card.cmd_len == sizeof card.cmd) run_command();
  } else if (byte == 0xfe) {
    assert(card.stream == 24);
    card.writing = true, card.received = 0;
  } else if (card.stream == 17) queue_data(disk[card.lba], 512), card.stream = 0;
  return 0xff;
}
static uint8_t exchange(uint8_t byte) {
  assert(spi_blocks[0].cr0 == 7);
  if (++wire == pull_at) present = false;
  uint8_t miso = present && !cs_level ? answer(byte) : 0xff;
  return wire == flip_at ? miso ^ 0x10 : miso;
}

void gpio_put(uint pin, bool level) {
  if (pin != CS) return;
  cs_level = level;
  if (!level) return;
  card.cmd_len = card.sent = card.queued = card.stream = 0;
  card.writing = false;
}
void gpio_set_dir(uint pin, bool out) { assert(pin != CS || !out || cs_level); }
void gpio_set_function(uint pin, int function) { (void)pin, (void)function; }
void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  assert(mode == PANIO_GPIO_INPUT && (pin != CS || pull == PANIO_GPIO_PULL_UP));
  gpio_put(pin, false);
}
uint32_t panio_hal_now_ms(void) { static uint32_t ms; return ms++; }
bool panio_rt_isr_push(panio_isr_event_t event) {
  assert(event.type == PANIO_EVENT_TASK_WAKE && event.id == 3);
  return ++wakes > 0;
}

uint spi_init(spi_inst_t *spi, uint hz) { return spi->cr1 = SPI_SSPCR1_SSE_BITS, hz; }
uint spi_set_baudrate(spi_inst_t *spi, uint hz) {
  assert(hz == 400000 || hz == 20000000);
  return spi->cpsr = hz;
}
void spi_set_format(spi_inst_t *spi, uint bits, int cpol, int cpha, int order) {
  assert(bits == 8 && cpol == SPI_CPOL_0 && cpha == SPI_CPHA_0 && order == SPI_MSB_FIRST);
  spi->cr0 = 7;
}
int spi_write_read_blocking(spi_inst_t *spi, const uint8_t *tx, uint8_t *rx, size_t len) {
  for (size_t i = 0; i < len; i++) rx[i] = exchange(tx[i]);
  return (void)spi, (int)len;
}
int spi_write_blocking(spi_inst_t *spi, const uint8_t *tx, size_t len) {
  for (size_t i = 0; i < len; i++) exchange(tx[i]);
  return (void)spi, (int)len;
}
int spi_read_blocking(spi_inst_t *spi, uint8_t fill, uint8_t *rx, size_t len) {
  for (size_t i = 0; i < len; i++) rx[i] = exchange(fill);
  return (void)spi, (int)len;
}

static void format(void) {
  static const uint8_t boot[] = {0xeb, 0x3c, 0x90, 'M', 'S', 'D', 'O', 'S', '5', '.', '0',
                                 0, 2, 1, 1, 0, 1, 0, 2, SECTORS, 0, 0xf8, 1, 0};
  memset(disk, 0, sizeof disk);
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

static bool arrange(char op, unsigned number) {
  switch (op) {
    case 'p': present = number, pull_at = -1ul; return true;
    case 'P': pull_at = wire + number; return true;
    case 'F': flip_at = wire + number; return true;
    case 'S': supported = number; return true;
    case 'N': format(); return true;
    case 'u': panio_hal_sd_unmount(); return true;
    default: return false;
  }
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

static int print_folding(void) {
  for (unsigned unit = 0; unit < 0x10000; unit++) printf("%u\\n", (unsigned)ff_wtoupper(unit));
  return 0;
}

int main(int argc, char **argv) {
  (void)argv;
  if (argc > 1) return print_folding();
  char op[2], hex[1024], path[512];
  unsigned number, done = 0;
  for (size_t i = 0; i < 32768; i++) data[i] = (uint8_t)(i * 7);
  format();
  spi_blocks[0] = (spi_hw_t){OTHER_CR0, SPI_SSPCR1_SSE_BITS, 0, OTHER_CPSR};
  while (scanf("%1s =%1023[0-9a-f] %u", op, hex, &number) == 3) {
    size_t used = 0;
    for (; hex[2 * used + 2]; used++) assert(sscanf(&hex[2 * used + 2], "%2hhx", (unsigned char *)&path[used]) == 1);
    path[used] = 0;
    if (!arrange(op[0], number)) {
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
/** Pull the card or flip an incoming bit after so many bytes, support the card, make a new volume. */
type Fault = "P" | "F" | "S" | "N";
type Step = readonly [operation: Operation | Fault, path?: string, number?: number];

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
  ["w", "straße.txt", 1],
  ["w", "STRASSE.TXT", 2],
  ["s", "straße.txt"],
  ["d", "straße.txt"],
  ["d", "STRASSE.TXT"],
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

async function writeAll(dir: string, files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries(files)) await Bun.write(path.join(dir, file), text);
}

function compile(dir: string, hal: string, sources: readonly string[]): string {
  const binary = path.join(dir, "harness");
  const includes = [dir, ...[hal, "sd", "include"].map((name) => path.join(RUNTIME, name))];
  const { exitCode, stderr } = Bun.spawnSync([
    "cc",
    ...["-std=gnu11", "-O1", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"],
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

async function buildHarness(sdk: string): Promise<string> {
  const dir = path.join(workDir, "host");
  const source = path.join(sdk, "lib/tinyusb/lib/fatfs/source");
  await writeAll(dir, { ...FAKE_SDK, "harness.c": HARNESS });
  for (const file of ["ff.c", "ff.h", "ffunicode.c", "diskio.h"]) {
    await copyFile(path.join(source, file), path.join(dir, file));
  }
  return compile(dir, "hal-rp2", [
    path.join(RUNTIME, "hal-rp2", "hal_rp2_sd.c"),
    path.join(RUNTIME, "sd", "panio_sd_spi.c"),
    ...["harness.c", "ff.c", "ffunicode.c"].map((name) => path.join(dir, name)),
  ]);
}

function run(command: string[], input = ""): string[] {
  const { stdout, stderr } = Bun.spawnSync(command, { stdin: Buffer.from(input) });
  expect(stderr.toString()).toBe("");
  return stdout.toString().trim().split("\n");
}

function runHarness(binary: string, script: readonly Step[]): string[] {
  const lines = script.map(
    ([operation, file = "", number = 0]) =>
      `${operation} =00${Buffer.from(file).toString("hex")} ${number}`,
  );
  return run([binary], lines.join("\n"));
}

const code = (name: SdError | "ok"): string => `${ERRORS.indexOf(name)}`;
/** Each of the operations below exchanges more bytes than this with the card. */
const OFFSETS = Array.from({ length: 1900 }, (_, index) => index + 1);
const FILE = `0 1000 ${checksum(pattern(1000))}`;

describe.skipIf(picoSdk === undefined)("the RP2 HAL on a computer", () => {
  let binary = "";

  beforeAll(async () => {
    binary = await buildHarness(picoSdk ?? "");
  }, 60_000);

  test("agrees with VirtualSdCard on every result", async () => {
    const card = new VirtualSdCard();
    card.setCapacityBytes(CLUSTERS * CLUSTER);
    const simulated: string[] = [];
    const operations = SCRIPT.filter(([operation]) => operation !== "p" && operation !== "u");
    for (const step of SCRIPT) {
      const line = await simulate(card, step);
      if (typeof line === "string") simulated.push(line);
    }
    const label = (line: string, index: number) => `${operations[index]?.join(" ")} -> ${line}`;
    expect(runHarness(binary, SCRIPT).map(label)).toEqual(simulated.map(label));
    expect(runHarness(binary, [["m", "", 1]])).toEqual([code("invalid")]);
    expect(runHarness(binary, FULL_DIRECTORY).slice(-3)).toEqual([
      code("ok"),
      code("no_space"),
      code("not_found"),
    ]);
  });

  test("tells the same file names apart as VirtualSdCard", async () => {
    const card = new VirtualSdCard();
    await card.mount({ sdmmc: false } as SdConfig);
    const folded = run([binary, "folding"]).map(Number);
    const cased = folded.flatMap((upper, unit) => {
      const char = String.fromCharCode(unit);
      const isCased = char.toUpperCase() !== char || char.toLowerCase() !== char;
      return isCased || upper !== unit ? [unit, upper] : [];
    });
    const seen = new Set<number>();
    for (const unit of new Set(cased)) {
      const upper = folded[unit] ?? unit;
      const result = await card.mkdir(String.fromCharCode(unit));
      expect([unit, status(result)]).toEqual([unit, seen.has(upper) ? 4 : 0]);
      seen.add(upper);
    }
    expect(seen.size).toBeGreaterThan(1000);
  });

  test.each<{ operation: Step }>([
    { operation: ["r", "f", 0] },
    { operation: ["w", "f", 1000] },
    { operation: ["a", "f", 1000] },
    { operation: ["k", "d"] },
  ])("a card pulled at any byte of $operation is lost until it is mounted", ({ operation }) => {
    const script = OFFSETS.flatMap((offset): Step[] => [
      ["N"],
      ["m"],
      ["w", "f", 1000],
      ["m"],
      ["P", "", offset],
      operation,
      ["p", "", 1],
      ["r", "f", 0],
      ["m"],
    ]);
    const results = runHarness(binary, script);
    expect(results.length).toBe(6 * OFFSETS.length);
    const [ok, noCard] = [code("ok"), code("no_card")];
    const expected = [ok, ok, ok, noCard, noCard, ok].join();
    const isWrong = (_: number, index: number) =>
      results.slice(6 * index, 6 * index + 6).join() !== expected;
    expect(OFFSETS.filter(isWrong)).toEqual([]);
  });

  test("a flipped bit fails a read or is harmless, and the card stays usable", () => {
    const reads = OFFSETS.flatMap((offset): Step[] => [
      ["m"],
      ["F", "", offset],
      ["r", "f", 0],
      ["r", "f", 0],
    ]);
    const results = runHarness(binary, [["m"], ["w", "f", 1000], ...reads]).slice(2);
    const flipped = results.filter((_, index) => index % 3 === 1);
    expect(new Set(flipped)).toEqual(new Set([FILE, code("io_error")]));
    expect(flipped.filter((line) => line !== FILE).length).toBeGreaterThan(1500);
    expect(new Set(results.filter((_, index) => index % 3 === 2))).toEqual(new Set([FILE]));
  });

  test("only a missing card fails to mount with no_card", () => {
    const flips = OFFSETS.flatMap((offset): Step[] => [["F", "", offset], ["m"]]);
    const unusable: Step[] = [["S"], ["m"], ["S", "", 1], ["m"], ["p"], ["m"]];
    expect(runHarness(binary, unusable)).toEqual([code("io_error"), code("ok"), code("no_card")]);
    expect(new Set(runHarness(binary, flips))).toEqual(new Set([code("ok"), code("io_error")]));
  });
});

/* ---- hal_esp32_sd.c on a computer: its worker over files that fail ---- */

const FAKE_IDF = {
  "driver/ledc.h": "typedef int ledc_mode_t, ledc_timer_t, ledc_channel_t;",
  "driver/rmt_tx.h": "typedef int esp_err_t, rmt_tx_channel_config_t, rmt_channel_handle_t;",
  "driver/spi_master.h": "typedef int spi_host_device_t;",
  "driver/gpio.h": `#pragma once
typedef int gpio_num_t;
enum { GPIO_NUM_MAX = 49 };
#define GPIO_IS_VALID_OUTPUT_GPIO(pin) ((pin) < GPIO_NUM_MAX)
esp_err_t gpio_pullup_en(gpio_num_t pin);
`,
  "driver/sdspi_host.h": `#pragma once
typedef struct { int max_freq_khz; } sdmmc_host_t;
typedef struct { int host_id, gpio_cs; } sdspi_device_config_t;
#define SDSPI_HOST_DEFAULT() {0}
#define SDSPI_DEVICE_CONFIG_DEFAULT() {0}
`,
  "sdmmc_cmd.h": `#pragma once
enum { ESP_OK, ESP_ERR_INVALID_ARG = 0x102, ESP_ERR_INVALID_STATE, ESP_ERR_TIMEOUT = 0x107 };
enum { SDMMC_FREQ_PROBING = 400, SDMMC_FREQ_DEFAULT = 20000 };
typedef struct { int unused; } sdmmc_card_t;
esp_err_t sdmmc_get_status(sdmmc_card_t *card);
`,
  "esp_vfs_fat.h": `#pragma once
#include "sdmmc_cmd.h"
typedef struct { int max_files; bool disk_status_check_enable; } esp_vfs_fat_mount_config_t;
esp_err_t esp_vfs_fat_sdspi_mount(const char *root, const sdmmc_host_t *host,
                                  const sdspi_device_config_t *device,
                                  const esp_vfs_fat_mount_config_t *config, sdmmc_card_t **out);
esp_err_t esp_vfs_fat_sdcard_unmount(const char *root, sdmmc_card_t *card);
`,
  "freertos/FreeRTOS.h": "enum { pdTRUE = 1, pdPASS = 1, portMAX_DELAY = -1 };",
  "freertos/task.h": `#pragma once
typedef void *TaskHandle_t;
int xTaskCreate(void (*run)(void *), const char *name, int stack, void *context, int priority,
                TaskHandle_t *out);
void xTaskNotifyGive(TaskHandle_t task);
int ulTaskNotifyTake(int clear, int ticks);
void vTaskDelay(int ticks);
`,
  "soc/soc_caps.h": "enum { SOC_SPI_PERIPH_NUM = 3 };",
};

/* The worker runs inside xTaskNotifyGive until it waits again. */
const ESP32_HARNESS = `#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <setjmp.h>
#include <stdbool.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

static enum { WORKS, BUS_FAULT, PULLED } next_read;
static bool present = true;

static int fake_open(const char *path, int flags, ...) {
  (void)path, (void)flags;
  return present ? 3 : (errno = ENODEV, -1);
}
static ssize_t fake_pread(int fd, void *buf, size_t len, off_t offset) {
  (void)fd, (void)buf, (void)offset;
  if (next_read == PULLED) present = false;
  return next_read == WORKS ? (ssize_t)len : (errno = EIO, -1);
}
static int fake_close(int fd) { return (void)fd, 0; }

#define open fake_open
#define pread fake_pread
#define close fake_close
#include "hal_esp32_sd.c"

static sdmmc_card_t slot;
static void (*work)(void *);
static bool notified;
static jmp_buf waiting;

int xTaskCreate(void (*run)(void *), const char *name, int stack, void *context, int priority,
                TaskHandle_t *out) {
  (void)name, (void)stack, (void)context, (void)priority;
  work = run;
  *out = &slot;
  return pdPASS;
}
void xTaskNotifyGive(TaskHandle_t task) {
  (void)task;
  notified = true;
  if (!setjmp(waiting)) work(NULL);
}
int ulTaskNotifyTake(int clear, int ticks) {
  (void)clear, (void)ticks;
  if (!notified) longjmp(waiting, 1);
  notified = false;
  return 1;
}
void vTaskDelay(int ticks) { (void)ticks; }
void panio_esp32_push(uint8_t core, panio_isr_event_t event) { assert(core == 0 && event.id == 3); }
void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  (void)pin, (void)mode, (void)pull;
}
esp_err_t gpio_pullup_en(gpio_num_t pin) { return (void)pin, ESP_OK; }
spi_host_device_t panio_esp32_spi_host_of(uint8_t bus) { return bus; }
esp_err_t panio_esp32_spi_host_acquire(spi_host_device_t host, uint8_t mosi, uint8_t miso,
                                       uint8_t sck) {
  return (void)host, (void)mosi, (void)miso, (void)sck, ESP_OK;
}
void panio_esp32_spi_host_release(spi_host_device_t host) { (void)host; }
esp_err_t sdmmc_get_status(sdmmc_card_t *of) {
  assert(of == &slot);
  return present ? ESP_OK : ESP_ERR_TIMEOUT;
}
esp_err_t esp_vfs_fat_sdspi_mount(const char *root, const sdmmc_host_t *host,
                                  const sdspi_device_config_t *device,
                                  const esp_vfs_fat_mount_config_t *config, sdmmc_card_t **out) {
  (void)root, (void)host, (void)device;
  assert(config->disk_status_check_enable);
  *out = &slot;
  return present ? ESP_OK : ESP_ERR_TIMEOUT;
}
esp_err_t esp_vfs_fat_sdcard_unmount(const char *root, sdmmc_card_t *of) {
  return (void)root, (void)of, ESP_OK;
}

int main(void) {
  const panio_sd_cfg_t config = {.sck = 18, .mosi = 23, .miso = 19, .cs = 5};
  static uint8_t buf[4];
  size_t len;
  panio_sd_fs_err_t err;
  for (int op; (op = getchar()) != EOF;) {
    if (op == 'i') present = true;
    else if (op == 'p') present = false;
    else if (op == 'm') {
      assert(panio_hal_sd_mount_async(&config, 3, &err) == PANIO_OK);
      printf("%d\\n", err);
    } else {
      next_read = op == 'r' ? WORKS : op == 'b' ? BUS_FAULT : PULLED;
      assert(panio_hal_sd_read_async("f", 0, buf, sizeof buf, &len, 3, &err) == PANIO_OK);
      assert(panio_hal_sd_is_mounted());
      printf("%d\\n", err);
    }
  }
}
`;

/** Mount, insert, pull, or a read that works, meets a bus fault or has its card pulled. */
type Esp32Step = "m" | "i" | "p" | "r" | "b" | "x";

test("the ESP32 HAL reports a card pulled during a read until it is mounted again", async () => {
  const dir = path.join(workDir, "host-esp32");
  await writeAll(dir, { ...FAKE_IDF, "harness.c": ESP32_HARNESS });
  const binary = compile(dir, "hal-esp32", [path.join(dir, "harness.c")]);
  const results = (steps: readonly Esp32Step[]) =>
    run([binary], steps.join("")).map((line) => ERRORS[Number(line)]);
  expect(results(["m", "b", "r"])).toEqual(["ok", "io_error", "ok"]);
  expect(results(["m", "x", "r", "i", "r", "m", "r"])).toEqual([
    "ok",
    "no_card",
    "no_card",
    "no_card",
    "ok",
    "ok",
  ]);
  expect(results(["m", "p", "r", "i", "r"])).toEqual(["ok", "no_card", "no_card"]);
}, 60_000);
