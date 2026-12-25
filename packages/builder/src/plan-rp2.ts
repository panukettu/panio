import path from "node:path";

import { type BoardManifest, getBoard } from "@panio/boards";

import { requirePackage } from "./cache.ts";
import { parseElf32 } from "./elf.ts";
import { COMMON_FLAGS, boardFlags } from "./flags.ts";
import { run } from "./process.ts";
import { SDKS, TOOLCHAINS } from "./registry.ts";
import { halFiles, runtimeIncludes } from "./runtime.ts";
import type { Bytes, BuildPlan, LinkInput, PlanContext, SourceGroup } from "./types.ts";
import { elfToUf2 } from "./uf2.ts";

/* Pico SDK sources behind the HAL. The linker drops whatever a program does not reach. */
const SDK_SOURCES = [
  "common/hardware_claim/claim.c",
  "common/pico_sync/critical_section.c",
  "common/pico_sync/lock_core.c",
  "common/pico_sync/mutex.c",
  "common/pico_sync/sem.c",
  "common/pico_time/time.c",
  "common/pico_time/timeout_helper.c",
  "common/pico_util/pheap.c",
  "common/pico_util/queue.c",
  "rp2_common/hardware_adc/adc.c",
  "rp2_common/hardware_boot_lock/boot_lock.c",
  "rp2_common/hardware_clocks/clocks.c",
  "rp2_common/hardware_dma/dma.c",
  "rp2_common/hardware_exception/exception.c",
  "rp2_common/hardware_flash/flash.c",
  "rp2_common/hardware_gpio/gpio.c",
  "rp2_common/hardware_i2c/i2c.c",
  "rp2_common/hardware_irq/irq.c",
  "rp2_common/hardware_irq/irq_handler_chain.S",
  "rp2_common/hardware_pio/pio.c",
  "rp2_common/hardware_pll/pll.c",
  "rp2_common/hardware_spi/spi.c",
  "rp2_common/hardware_sync/sync.c",
  "rp2_common/hardware_sync_spin_lock/sync_spin_lock.c",
  "rp2_common/hardware_ticks/ticks.c",
  "rp2_common/hardware_timer/timer.c",
  "rp2_common/hardware_uart/uart.c",
  "rp2_common/hardware_vreg/vreg.c",
  "rp2_common/hardware_watchdog/watchdog.c",
  "rp2_common/hardware_xip_cache/xip_cache.c",
  "rp2_common/hardware_xosc/xosc.c",
  "rp2_common/pico_bootrom/bootrom.c",
  "rp2_common/pico_bootrom/bootrom_lock.c",
  "rp2_common/pico_clib_interface/newlib_interface.c",
  "rp2_common/pico_crt0/crt0.S",
  "rp2_common/pico_fix/rp2040_usb_device_enumeration/rp2040_usb_device_enumeration.c",
  "rp2_common/pico_multicore/multicore.c",
  "rp2_common/pico_platform_panic/panic.c",
  "rp2_common/pico_runtime/runtime.c",
  "rp2_common/pico_runtime_init/runtime_init.c",
  "rp2_common/pico_runtime_init/runtime_init_clocks.c",
  "rp2_common/pico_runtime_init/runtime_init_stack_guard.c",
  "rp2_common/pico_standard_binary_info/standard_binary_info.c",
  "rp2_common/pico_stdio/stdio.c",
  "rp2_common/pico_stdio_usb/stdio_usb.c",
  "rp2_common/pico_stdio_usb/stdio_usb_descriptors.c",
  "rp2_common/pico_unique_id/unique_id.c",
  "rp2_common/pico_usb_reset/usb_reset.c",
] as const;

const TINYUSB_SOURCES = [
  "class/cdc/cdc_device.c",
  "common/tusb_fifo.c",
  "device/usbd.c",
  "device/usbd_control.c",
  "portable/raspberrypi/rp2040/dcd_rp2040.c",
  "portable/raspberrypi/rp2040/rp2040_usb.c",
  "tusb.c",
] as const;

const WIRELESS_SOURCES = [
  "src/rp2_common/pico_async_context/async_context_base.c",
  "src/rp2_common/pico_async_context/async_context_threadsafe_background.c",
  "src/rp2_common/pico_cyw43_arch/cyw43_arch.c",
  "src/rp2_common/pico_cyw43_arch/cyw43_arch_threadsafe_background.c",
  "src/rp2_common/pico_cyw43_driver/cyw43_bus_pio_spi.c",
  "src/rp2_common/pico_cyw43_driver/cyw43_driver.c",
  "lib/cyw43-driver/src/cyw43_ctrl.c",
  "lib/cyw43-driver/src/cyw43_ll.c",
  "lib/cyw43-driver/src/cyw43_lwip.c",
  "lib/cyw43-driver/src/cyw43_stats.c",
] as const;

const SDK_DEFINES = [
  "-DNDEBUG",
  "-DPICO_ON_DEVICE=1",
  "-DPICO_NO_HARDWARE=0",
  "-DPICO_BUILD=1",
  "-DPICO_NO_FLASH=0",
  "-DPICO_COPY_TO_RAM=0",
  "-DPICO_USE_BLOCKED_RAM=0",
  "-DPICO_XIP_RAM=0",
  // hal_rp2.c defines panic(), so that printf stays out of the firmware
  "-DPICO_PANIC_FUNCTION=",
  "-DLIB_PICO_MULTICORE=1",
  "-DLIB_PICO_STDIO=1",
  "-DLIB_PICO_STDIO_USB=1",
  "-DPICO_RP2040_USB_DEVICE_UFRAME_FIX=1",
  "-DCFG_TUSB_MCU=OPT_MCU_RP2040",
  "-DCFG_TUSB_OS=OPT_OS_PICO",
  "-DCFG_TUSB_DEBUG=0",
];

const WIRELESS_DEFINES = ["-DCYW43_LWIP=0", "-DPICO_CYW43_ARCH_THREADSAFE_BACKGROUND=1"];

const BOOT2_PAYLOAD_BYTES = 252;
const NANO_LIBC = ["--specs=nano.specs", "--specs=nosys.specs"];

interface Rp2Context {
  readonly sdk: string;
  readonly compiler: string;
  readonly chip: "rp2040" | "rp2350";
  readonly board: BoardManifest;
  /** CPU, executor and SDK configuration flags, without include paths. */
  readonly flags: readonly string[];
}

/** SDK board headers spell the wireless boards `pico_w` and `pico2_w`. */
function sdkBoardName({ id }: BoardManifest): string {
  return id.endsWith("w") ? `${id.slice(0, -1)}_w` : id;
}

function sdkFlags(board: BoardManifest): readonly string[] {
  const wireless = board.wireless.length > 0;
  return [
    `-DPICO_${board.mcu.toUpperCase()}=1`,
    `-DPICO_BOARD="${sdkBoardName(board)}"`,
    ...SDK_DEFINES,
    ...(wireless ? WIRELESS_DEFINES : []),
  ];
}

/* ---- HAL archive ---- */

async function sdkIncludes({ sdk, chip }: Rp2Context, generated: string): Promise<string[]> {
  const src = path.join(sdk, "src");
  const glob = new Bun.Glob(`{common,rp2_common,${chip}}/*/include`);
  const components = await Array.fromAsync(glob.scan({ cwd: src, onlyFiles: false }));
  return [
    generated,
    ...components
      .toSorted((a, b) => a.localeCompare(b))
      .map((component) => path.join(src, component)),
    path.join(src, "boards", "include"),
    path.join(src, "rp2_common", "pico_fix", "rp2040_usb_device_enumeration", "include"),
    path.join(src, "rp2_common", "cmsis", "stub", "CMSIS", "Core", "Include"),
    path.join(src, "rp2_common", "cmsis", "stub", "CMSIS", "Device", chip.toUpperCase(), "Include"),
    path.join(sdk, "lib", "tinyusb", "src"),
    path.join(sdk, "lib", "cyw43-driver", "src"),
    path.join(sdk, "lib", "cyw43-driver", "firmware"),
  ].map((directory) => `-I${directory}`);
}

/** The two headers that the SDK's CMake build generates. */
async function writeGeneratedHeaders(context: Rp2Context, directory: string): Promise<void> {
  const [major, minor, revision] = SDKS["pico-sdk"].version.split(".");
  const version = [
    "#pragma once",
    `#define PICO_SDK_VERSION_MAJOR ${major}`,
    `#define PICO_SDK_VERSION_MINOR ${minor}`,
    `#define PICO_SDK_VERSION_REVISION ${revision}`,
    `#define PICO_SDK_VERSION_STRING "${SDKS["pico-sdk"].version}"`,
  ];
  const config = [
    `#include "boards/${sdkBoardName(context.board)}.h"`,
    '#include "cmsis/rename_exceptions.h"',
  ];
  await Promise.all([
    Bun.write(path.join(directory, "pico", "version.h"), `${version.join("\n")}\n`),
    Bun.write(path.join(directory, "pico", "config_autogen.h"), `${config.join("\n")}\n`),
  ]);
}

/** CRC-32/MPEG-2, which the RP2040 boot ROM checks over the second stage. */
function bootRomCrc(data: Uint8Array): number {
  let crc = 0xff_ff_ff_ff;
  for (const byte of data) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc << 1) ^ (crc < 0 ? 0x04_c1_1d_b7 : 0);
    }
  }
  return crc >>> 0;
}

function boot2Assembly(code: Bytes): string {
  if (code.byteLength > BOOT2_PAYLOAD_BYTES) {
    throw new Error("the RP2040 second stage bootloader exceeds 252 bytes");
  }
  const image = new Uint8Array(BOOT2_PAYLOAD_BYTES + 4);
  image.set(code);
  const checksum = bootRomCrc(image.subarray(0, BOOT2_PAYLOAD_BYTES));
  new DataView(image.buffer).setUint32(BOOT2_PAYLOAD_BYTES, checksum, true);
  return `.section .boot2, "ax"\n.byte ${image.join(", ")}\n`;
}

/** Links the flash setup code on its own, then embeds it as checksummed data. */
async function buildBoot2(
  { sdk, compiler, flags }: Rp2Context,
  includes: readonly string[],
  workDir: string,
): Promise<string> {
  const stage2 = path.join(sdk, "src", "rp2040", "boot_stage2");
  const elfPath = path.join(workDir, "boot2.elf");
  await run([
    compiler,
    ...flags,
    ...includes,
    `-I${path.join(stage2, "asminclude")}`,
    "-nostdlib",
    `-Wl,--script=${path.join(stage2, "boot_stage2.ld")}`,
    path.join(stage2, "compile_time_choice.S"),
    "-o",
    elfPath,
  ]);
  const { loaded } = parseElf32(await Bun.file(elfPath).bytes());
  const [code] = loaded;
  const source = path.join(workDir, "boot2.S");
  await Bun.write(source, boot2Assembly(code?.data ?? new Uint8Array()));
  return source;
}

function sdkFiles({ sdk, chip, board }: Rp2Context): readonly string[] {
  const int64 = chip === "rp2040" ? ["src/rp2_common/pico_int64_ops/pico_int64_ops_aeabi.S"] : [];
  return [
    ...SDK_SOURCES.map((file) => `src/${file}`),
    `src/${chip}/pico_platform/platform.c`,
    ...int64,
    ...TINYUSB_SOURCES.map((file) => `lib/tinyusb/src/${file}`),
    ...(board.wireless.length > 0 ? WIRELESS_SOURCES : []),
  ].map((file) => path.join(sdk, file));
}

async function rp2Sources(
  context: Rp2Context,
  runtimeDir: string,
  workDir: string,
): Promise<readonly SourceGroup[]> {
  const generated = path.join(workDir, "generated");
  await writeGeneratedHeaders(context, generated);
  const { sources } = await halFiles(runtimeDir, "rp2");
  const includes = await sdkIncludes(context, generated);
  const boot2 = context.chip === "rp2040" ? [await buildBoot2(context, includes, workDir)] : [];
  const halIncludes = [...runtimeIncludes(runtimeDir), `-I${path.join(runtimeDir, "hal-rp2")}`];
  const system = includes.map((flag) => flag.replace(/^-I/u, "-isystem"));
  return [
    { files: sources, flags: [...COMMON_FLAGS, ...context.flags, ...halIncludes, ...system] },
    {
      files: [...sdkFiles(context), ...boot2],
      // The SDK uses GNU inline assembly keywords
      flags: [...COMMON_FLAGS, "-std=gnu11", "-w", ...context.flags, ...halIncludes, ...includes],
    },
  ];
}

/* ---- Link ---- */

function region(name: string, origin: string, bytes: number): string {
  return `${name} : ORIGIN = ${origin}, LENGTH = ${bytes}\n`;
}

async function linkRp2(
  { sdk, chip, board, flags }: Rp2Context,
  { appObject, archive, output, outDir }: LinkInput,
): Promise<readonly string[]> {
  const scripts = path.join(outDir, "linker");
  await Promise.all([
    Bun.write(
      path.join(scripts, "pico_flash_region.ld"),
      region("FLASH(rx)", "0x10000000", board.flashBytes),
    ),
    Bun.write(path.join(scripts, "pico_psram_region.ld"), region("PSRAM(rwx)", "0x11000000", 0)),
  ]);
  const platform = path.join(sdk, "src", chip, "pico_platform");
  const standardLink = path.join(sdk, "src", "rp2_common", "pico_standard_link");
  return [
    ...flags,
    ...NANO_LIBC,
    "-nostartfiles",
    "-Wl,--gc-sections,-z,max-page-size=4096,--no-warn-rwx-segments,--build-id=none",
    `-L${scripts}`,
    `-L${path.join(platform, "script_include")}`,
    `-L${path.join(standardLink, "script_include")}`,
    `-Wl,--script=${path.join(platform, "script_include", "default_locations.ld")}`,
    `-T${path.join(platform, "memmap_default.ld")}`,
    appObject,
    // Start-up hooks and interrupt handlers are found by section, not by symbol
    "-Wl,--whole-archive",
    archive,
    "-Wl,--no-whole-archive",
    "-lm",
    "-o",
    output,
  ];
}

export async function planRp2({ board, runtimeDir, search }: PlanContext): Promise<BuildPlan> {
  const [toolchain, sdk, { inputs }] = await Promise.all([
    requirePackage("arm-none-eabi-gcc", search),
    requirePackage("pico-sdk", search),
    halFiles(runtimeDir, "rp2"),
  ]);
  const { toolPrefix, version } = TOOLCHAINS["arm-none-eabi-gcc"];
  const manifest = getBoard(board);
  const { cpu, defines } = boardFlags(manifest);
  const chip = manifest.mcu === "rp2040" ? "rp2040" : "rp2350";
  const compiler = path.join(toolchain, "bin", `${toolPrefix}gcc`);
  const flags = [...cpu, ...defines, ...sdkFlags(manifest)];
  const context: Rp2Context = { sdk, compiler, chip, board: manifest, flags };
  return {
    compiler,
    archiver: path.join(toolchain, "bin", `${toolPrefix}gcc-ar`),
    appFlags: [...COMMON_FLAGS, ...cpu, ...defines, ...runtimeIncludes(runtimeDir)],
    hashedFiles: inputs,
    hashedText: [version, toolchain, sdk, ...COMMON_FLAGS, ...flags, ...sdkFiles(context)],
    halSources: async (workDir) => rp2Sources(context, runtimeDir, workDir),
    linkArguments: async (input) => linkRp2(context, input),
    artifactFormat: "uf2",
    convert: async (elf) => elfToUf2(elf, chip === "rp2040" ? "rp2040" : "rp2350-arm-s"),
  };
}
