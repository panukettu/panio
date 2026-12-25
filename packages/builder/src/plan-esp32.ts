import path from "node:path";

import { type BoardId, getBoard } from "@panio/boards";

import { requirePackage } from "./cache.ts";
import { parseElf32 } from "./elf.ts";
import { buildPartitionTable, elfToEspImage, packEsp32MergedImage } from "./esp-image.ts";
import { COMMON_FLAGS, boardFlags } from "./flags.ts";
import { SDKS, TOOLCHAINS } from "./registry.ts";
import { halFiles, runtimeIncludes } from "./runtime.ts";
import type {
  BuildPlan,
  Elf32,
  Esp32BoardId,
  LinkInput,
  PlanContext,
  SourceGroup,
} from "./types.ts";

/** Directory of the SDK build whose flash mode matches the image headers written by esp-image. */
const FLASH_VARIANT = "dio_qspi";
const BOOTLOADER = "bootloader_dio_80m.elf";

/** ESP-IDF headers use GNU keywords, which -std=c11 reserves for the user. */
const HAL_DEFINES = [
  "-DESP_PLATFORM",
  "-D_GNU_SOURCE",
  "-DSOC_MMU_PAGE_SIZE=CONFIG_MMU_PAGE_SIZE",
  "-DSOC_XTAL_FREQ_MHZ=CONFIG_XTAL_FREQ",
  "-Dasm=__asm__",
  "-Dtypeof=__typeof__",
] as const;

/** ESP-IDF components whose headers the HAL can reach. */
const HEADER_COMPONENTS =
  /^(?:esp_adc|esp_common|esp_driver_\w+|esp_hw_support|esp_pm|esp_ringbuf|esp_rom|esp_system|esp_timer|freertos|hal|heap|log|newlib|riscv|soc|xtensa)\//u;

/** ESP-IDF components behind the HAL and the start-up code, as far as a chip has them. Radio and
 * protocol stacks stay out. */
const LIBRARIES = new Set(
  [
    "app_update",
    "bootloader_support",
    "coexist",
    "cxx",
    "efuse",
    "esp_adc",
    "esp_app_format",
    "esp_bootloader_format",
    "esp_coex",
    "esp_common",
    "esp_driver_gpio",
    "esp_driver_i2c",
    "esp_driver_ledc",
    "esp_driver_rmt",
    "esp_driver_spi",
    "esp_driver_uart",
    "esp_driver_usb_serial_jtag",
    "esp_hw_support",
    "esp_mm",
    "esp_partition",
    "esp_pm",
    "esp_psram",
    "esp_ringbuf",
    "esp_rom",
    "esp_security",
    "esp_system",
    "esp_timer",
    "esp_vfs_console",
    "espcoredump",
    "freertos",
    "hal",
    "heap",
    "log",
    "newlib",
    "pthread",
    "riscv",
    "soc",
    "spi_flash",
    "vfs",
    "xt_hal",
    "xtensa",
  ].map((name) => `-l${name}`),
);

/** Start-up hooks requested by name for components that are not linked, and by Arduino. */
const UNUSED_ROOTS =
  /^(?:_Z5setupv|_Z4loopv|nvs_sec_provider_\w+|include_esp_phy_override|esp_system_include_coredump_init|__ubsan_include|__cx\w+_dummy)$/u;

interface Esp32Context {
  readonly board: Esp32BoardId;
  readonly flashBytes: number;
  /** `<sdk>/<chip>` */
  readonly chipDir: string;
  readonly cpu: readonly string[];
  readonly defines: readonly string[];
}

function isEsp32Board(board: string): board is Esp32BoardId {
  return board.startsWith("esp32-");
}

async function readFlags({ chipDir }: Esp32Context, name: string): Promise<string[]> {
  const text = await Bun.file(path.join(chipDir, "flags", name)).text();
  return text.split(/\s+/u).filter((flag) => flag !== "");
}

/* ---- HAL archive ---- */

async function halSources(
  context: Esp32Context,
  runtimeDir: string,
): Promise<readonly SourceGroup[]> {
  const [{ sources }, includes] = await Promise.all([
    halFiles(runtimeDir, "esp32"),
    readFlags(context, "includes"),
  ]);
  const headers = includes
    .filter((directory) => HEADER_COMPONENTS.test(directory))
    .map((directory) => path.join(context.chipDir, "include", directory));
  const system = [path.join(context.chipDir, FLASH_VARIANT, "include"), ...headers];
  return [
    {
      files: sources,
      flags: [
        ...COMMON_FLAGS,
        ...context.cpu,
        ...context.defines,
        ...HAL_DEFINES,
        ...runtimeIncludes(runtimeDir),
        ...system.map((directory) => `-isystem${directory}`),
      ],
    },
  ];
}

/* ---- Link ---- */

/** Keeps `-u <symbol>` pairs and linker options, minus those for components left out. */
function linkOptions(flags: readonly string[]): string[] {
  const roots = flags
    .filter((_, index) => flags[index - 1] === "-u")
    .filter((symbol) => !UNUSED_ROOTS.test(symbol));
  const options = flags.filter(
    (flag) => flag.startsWith("-Wl,") && !flag.includes("--cref") && !flag.includes("mbedtls"),
  );
  return [...options, ...roots.flatMap((symbol) => ["-u", symbol])];
}

async function linkEsp32(
  context: Esp32Context,
  { appObject, archive, output }: LinkInput,
): Promise<readonly string[]> {
  const { chipDir, cpu } = context;
  const [flags, scripts, available] = await Promise.all([
    readFlags(context, "ld_flags"),
    readFlags(context, "ld_scripts"),
    readFlags(context, "ld_libs"),
  ]);
  return [
    ...cpu,
    "-nostartfiles",
    ...linkOptions(flags),
    `-L${path.join(chipDir, FLASH_VARIANT)}`,
    `-L${path.join(chipDir, "ld")}`,
    `-L${path.join(chipDir, "lib")}`,
    ...scripts,
    appObject,
    "-Wl,--start-group",
    archive,
    ...LIBRARIES.intersection(new Set(available)),
    "-lc",
    "-lm",
    "-lgcc",
    "-Wl,--end-group",
    "-o",
    output,
  ];
}

/* ---- Artifact ---- */

async function mergedImage(context: Esp32Context, application: Elf32): Promise<Uint8Array> {
  const { board, chipDir, flashBytes } = context;
  const bootloader = parseElf32(await Bun.file(path.join(chipDir, "bin", BOOTLOADER)).bytes());
  return packEsp32MergedImage({
    board,
    bootloader: elfToEspImage(bootloader, { board, flashBytes }),
    partitionTable: buildPartitionTable(flashBytes),
    application: elfToEspImage(application, { board, flashBytes }),
  });
}

function createContext(board: BoardId, sdk: string): Esp32Context {
  if (!isEsp32Board(board)) {
    throw new Error(`${board} is not an ESP32 board`);
  }
  const manifest = getBoard(board);
  const { cpu, defines } = boardFlags(manifest);
  const { flashBytes, mcu } = manifest;
  return { board, flashBytes, chipDir: path.join(sdk, mcu), cpu, defines };
}

export async function planEsp32({ board, runtimeDir, search }: PlanContext): Promise<BuildPlan> {
  const { toolPrefix, version, id } = TOOLCHAINS[getBoard(board).toolchain];
  const [toolchain, sdk, { inputs }] = await Promise.all([
    requirePackage(id, search),
    requirePackage("esp-idf", search),
    halFiles(runtimeDir, "esp32"),
  ]);
  const context = createContext(board, sdk);
  const shared = [...COMMON_FLAGS, ...context.cpu, ...context.defines];
  return {
    compiler: path.join(toolchain, "bin", `${toolPrefix}gcc`),
    archiver: path.join(toolchain, "bin", `${toolPrefix}gcc-ar`),
    appFlags: [...shared, ...runtimeIncludes(runtimeDir)],
    hashedFiles: inputs,
    hashedText: [version, toolchain, SDKS["esp-idf"].version, sdk, ...shared, ...HAL_DEFINES],
    halSources: async () => halSources(context, runtimeDir),
    linkArguments: async (input) => linkEsp32(context, input),
    artifactFormat: "bin",
    convert: async (elf) => mergedImage(context, elf),
  };
}
