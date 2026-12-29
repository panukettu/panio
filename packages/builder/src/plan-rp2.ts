import path from "node:path";

import { applicationFlashBytes, type BoardManifest, getBoard } from "#boards";

import { requirePackage } from "./cache.ts";
import { parseElf32 } from "./elf.ts";
import { COMMON_FLAGS, boardFlags, normalizeFeatures } from "./flags.ts";
import { run } from "./process.ts";
import { SDKS, TOOLCHAINS } from "./registry.ts";
import { halFiles, runtimeIncludes } from "./runtime.ts";
import type {
  BuildFeatures,
  BuildPlan,
  Bytes,
  LinkInput,
  PlanContext,
  SourceGroup,
} from "./types.ts";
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
  "rp2_common/hardware_rosc/rosc.c",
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

const SLEEP_SOURCES = {
  rp2040: ["rp2_common/hardware_rtc/rtc.c"],
  rp2350: ["rp2_common/hardware_powman/powman.c", "rp2_common/pico_aon_timer/aon_timer.c"],
};

const FATFS = "lib/tinyusb/lib/fatfs/source";
const FATFS_SOURCES = ["ff.c", "ffunicode.c"] as const;
const FATFS_HEADERS = ["ff.h", "diskio.h"] as const;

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

/** IPv4 with DHCP, DNS and raw TCP. */
const WIFI_SOURCES = [
  "src/rp2_common/pico_lwip/lwip_nosys.c",
  "src/rp2_common/pico_rand/rand.c",
  "lib/lwip/src/core/def.c",
  "lib/lwip/src/core/dns.c",
  "lib/lwip/src/core/inet_chksum.c",
  "lib/lwip/src/core/init.c",
  "lib/lwip/src/core/ip.c",
  "lib/lwip/src/core/ipv4/dhcp.c",
  "lib/lwip/src/core/ipv4/etharp.c",
  "lib/lwip/src/core/ipv4/icmp.c",
  "lib/lwip/src/core/ipv4/ip4.c",
  "lib/lwip/src/core/ipv4/ip4_addr.c",
  "lib/lwip/src/core/mem.c",
  "lib/lwip/src/core/memp.c",
  "lib/lwip/src/core/netif.c",
  "lib/lwip/src/core/pbuf.c",
  "lib/lwip/src/core/tcp.c",
  "lib/lwip/src/core/tcp_in.c",
  "lib/lwip/src/core/tcp_out.c",
  "lib/lwip/src/core/timeouts.c",
  "lib/lwip/src/core/udp.c",
  "lib/lwip/src/netif/ethernet.c",
] as const;

/** A GATT server without classic Bluetooth. The SDK's btstack_cyw43.c stays out, because it keeps
 * bonds in flash; hal_rp2_ble.c takes its place. */
const BLE_SOURCES = [
  "src/rp2_common/pico_btstack/btstack_run_loop_async_context.c",
  "src/rp2_common/pico_cyw43_driver/btstack_chipset_cyw43.c",
  "src/rp2_common/pico_cyw43_driver/btstack_hci_transport_cyw43.c",
  "src/rp2_common/pico_cyw43_driver/cybt_shared_bus/cybt_shared_bus.c",
  "src/rp2_common/pico_cyw43_driver/cybt_shared_bus/cybt_shared_bus_driver.c",
  "lib/btstack/3rd-party/rijndael/rijndael.c",
  "lib/btstack/src/ad_parser.c",
  "lib/btstack/src/ble/att_db.c",
  "lib/btstack/src/ble/att_db_util.c",
  "lib/btstack/src/ble/att_dispatch.c",
  "lib/btstack/src/ble/att_server.c",
  "lib/btstack/src/ble/le_device_db_memory.c",
  "lib/btstack/src/ble/sm.c",
  "lib/btstack/src/btstack_crypto.c",
  "lib/btstack/src/btstack_linked_list.c",
  "lib/btstack/src/btstack_memory.c",
  "lib/btstack/src/btstack_memory_pool.c",
  "lib/btstack/src/btstack_run_loop.c",
  "lib/btstack/src/btstack_run_loop_base.c",
  "lib/btstack/src/btstack_tlv.c",
  "lib/btstack/src/btstack_tlv_none.c",
  "lib/btstack/src/btstack_util.c",
  "lib/btstack/src/hci.c",
  "lib/btstack/src/hci_cmd.c",
  "lib/btstack/src/hci_dump.c",
  "lib/btstack/src/hci_event.c",
  "lib/btstack/src/hci_event_builder.c",
  "lib/btstack/src/l2cap.c",
  "lib/btstack/src/l2cap_signaling.c",
] as const;

const WIFI_INCLUDES = ["lib/lwip/src/include"] as const;

const LWIP_FILES = new Set(
  WIFI_SOURCES.filter((file) => file.includes("lwip")).map((file) => path.basename(file)),
);
const BLE_FILES = new Set([...BLE_SOURCES.map((file) => path.basename(file)), "gatt_client.c"]);

export function picoLibrary(file: string) {
  if (LWIP_FILES.has(file)) {
    return "lwip";
  }
  if (BLE_FILES.has(file)) {
    return "ble";
  }
  return file.startsWith("cyw43_") ? "wifi" : "sdk";
}

const BLE_INCLUDES = [
  "src/rp2_common/pico_cyw43_driver/cybt_shared_bus",
  "lib/btstack/src",
  "lib/btstack/3rd-party/micro-ecc",
  "lib/btstack/3rd-party/rijndael",
  "lib/btstack/platform/embedded",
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

const BOOT2_PAYLOAD_BYTES = 252;
const NANO_LIBC = ["--specs=nano.specs", "--specs=nosys.specs"];

interface Rp2Context {
  readonly sdk: string;
  readonly compiler: string;
  readonly chip: "rp2040" | "rp2350";
  readonly board: BoardManifest;
  /** Normalized. */
  readonly features: BuildFeatures;
  /** CPU, executor and SDK configuration flags, without include paths. */
  readonly flags: readonly string[];
}

/** SDK board headers spell the wireless boards `pico_w` and `pico2_w`. */
function sdkBoardName({ id, sdkBoard }: BoardManifest): string {
  return sdkBoard ?? (id.endsWith("w") ? `${id.slice(0, -1)}_w` : id);
}

function wirelessDefines({
  wifi = false,
  ble = false,
  bleCentral,
}: BuildFeatures): readonly string[] {
  return [
    `-DCYW43_LWIP=${wifi ? 1 : 0}`,
    "-DPICO_CYW43_ARCH_THREADSAFE_BACKGROUND=1",
    ...(ble ? ["-DCYW43_ENABLE_BLUETOOTH=1", "-DENABLE_BLE=1"] : []),
    ...(bleCentral ? ["-DENABLE_LE_CENTRAL", "-DMAX_NR_GATT_CLIENTS=1"] : []),
  ];
}

function sdkFlags(board: BoardManifest, features: BuildFeatures): readonly string[] {
  return [
    `-DPICO_${board.mcu.toUpperCase()}=1`,
    `-DPICO_BOARD="${sdkBoardName(board)}"`,
    ...SDK_DEFINES,
    ...(features.persist ? [`-DPANIO_PERSIST_OFFSET=${applicationFlashBytes(board, true)}`] : []),
    ...(board.wireless.length > 0 ? wirelessDefines(features) : []),
  ];
}

/* ---- HAL archive ---- */

function radioIncludes({ wifi = false, ble = false }: BuildFeatures): readonly string[] {
  return [...(wifi ? WIFI_INCLUDES : []), ...(ble ? BLE_INCLUDES : [])];
}

async function sdkIncludes(context: Rp2Context, generated: string): Promise<string[]> {
  const { sdk, chip, features } = context;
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
    ...radioIncludes(features).map((directory) => path.join(sdk, directory)),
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

/** Copies FatFs away from the SDK's ffconf.h, which ff.h would find before the one in hal-rp2. */
async function copyFatFs({ sdk, features }: Rp2Context, directory: string): Promise<string[]> {
  if (!features.sd) {
    return [];
  }
  await Promise.all(
    [...FATFS_SOURCES, ...FATFS_HEADERS].map(async (file) =>
      Bun.write(path.join(directory, file), Bun.file(path.join(sdk, FATFS, file))),
    ),
  );
  return FATFS_SOURCES.map((file) => path.join(directory, file));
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

function radioSources({ wifi = false, ble = false }: BuildFeatures): readonly string[] {
  return [...(wifi ? WIFI_SOURCES : []), ...(ble ? BLE_SOURCES : [])];
}

function sdkFiles({ sdk, chip, board, features }: Rp2Context): readonly string[] {
  const int64 = chip === "rp2040" ? ["src/rp2_common/pico_int64_ops/pico_int64_ops_aeabi.S"] : [];
  return [
    ...SDK_SOURCES.map((file) => `src/${file}`),
    ...(features.persist ? ["src/rp2_common/pico_flash/flash.c"] : []),
    ...SLEEP_SOURCES[chip].map((file) => `src/${file}`),
    `src/${chip}/pico_platform/platform.c`,
    ...int64,
    ...TINYUSB_SOURCES.map((file) => `lib/tinyusb/src/${file}`),
    ...(board.wireless.length > 0 ? WIRELESS_SOURCES : []),
    ...radioSources(features),
    ...(features.bleCentral ? ["lib/btstack/src/ble/gatt_client.c"] : []),
  ].map((file) => path.join(sdk, file));
}

function runtimeHalIncludes(runtimeDir: string, features: BuildFeatures): readonly string[] {
  const directories = ["hal-rp2", ...(features.wifi === true ? ["net"] : [])];
  return [
    ...runtimeIncludes(runtimeDir, features),
    ...directories.map((directory) => `-I${path.join(runtimeDir, directory)}`),
  ];
}

// At -Os the RAM lockout handler can call a flash copy of the FIFO acknowledgement.
const LOCKOUT_FLAGS = ["-O2"];

function sdkGroups(context: Rp2Context, files: string[], flags: string[]): SourceGroup[] {
  if (!context.features.persist) {
    return [{ files, flags }];
  }
  const { victim = [], other = [] } = Object.groupBy(files, (file) =>
    file.endsWith(path.join("pico_multicore", "multicore.c")) ? "victim" : "other",
  );
  return [
    { files: other, flags },
    { files: victim, flags: [...flags, ...LOCKOUT_FLAGS] },
  ];
}

async function rp2Sources(
  context: Rp2Context,
  runtimeDir: string,
  workDir: string,
): Promise<readonly SourceGroup[]> {
  const generated = path.join(workDir, "generated");
  await writeGeneratedHeaders(context, generated);
  const fatFs = await copyFatFs(context, generated);
  const { sources } = await halFiles(runtimeDir, "rp2", context.features);
  const includes = await sdkIncludes(context, generated);
  const boot2 = context.chip === "rp2040" ? [await buildBoot2(context, includes, workDir)] : [];
  const halIncludes = runtimeHalIncludes(runtimeDir, context.features);
  const system = includes.map((flag) => flag.replace(/^-I/u, "-isystem"));
  return [
    { files: sources, flags: [...COMMON_FLAGS, ...context.flags, ...halIncludes, ...system] },
    ...sdkGroups(
      context,
      [...sdkFiles(context), ...fatFs, ...boot2],
      [...COMMON_FLAGS, "-std=gnu11", "-w", ...context.flags, ...halIncludes, ...includes],
    ),
  ];
}

/* ---- Link ---- */

function region(name: string, origin: string, bytes: number): string {
  return `${name} : ORIGIN = ${origin}, LENGTH = ${bytes}\n`;
}

function linkerFiles({ board, features }: Rp2Context) {
  return {
    "linker/pico_flash_region.ld": region(
      "FLASH(rx)",
      "0x10000000",
      applicationFlashBytes(board, features.persist),
    ),
    "linker/pico_psram_region.ld": region("PSRAM(rwx)", "0x11000000", 0),
  };
}

function linkRp2(
  { sdk, chip, flags }: Rp2Context,
  { appObject, archive, output, outDir }: LinkInput,
): readonly string[] {
  const scripts = path.join(outDir, "linker");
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

function sdkInputs(context: Rp2Context): readonly string[] {
  const lockout = context.features.persist ? LOCKOUT_FLAGS : [];
  return [...COMMON_FLAGS, ...context.flags, ...sdkFiles(context), ...lockout];
}

export async function planRp2({
  board,
  features: requested = {},
  runtimeDir,
  search,
}: PlanContext): Promise<BuildPlan> {
  const features = normalizeFeatures(requested);
  const [toolchain, sdk, { inputs }] = await Promise.all([
    requirePackage("arm-none-eabi-gcc", search),
    requirePackage("pico-sdk", search),
    halFiles(runtimeDir, "rp2", features),
  ]);
  const { toolPrefix, version } = TOOLCHAINS["arm-none-eabi-gcc"];
  const manifest = getBoard(board);
  const { cpu, defines } = boardFlags(manifest, features);
  const chip = manifest.mcu === "rp2040" ? "rp2040" : "rp2350";
  const compiler = path.join(toolchain, "bin", `${toolPrefix}gcc`);
  const shared = [...cpu, ...defines, `-DPICO_FLASH_SIZE_BYTES=${manifest.flashBytes}`];
  const flags = [...shared, ...sdkFlags(manifest, features)];
  const context: Rp2Context = { sdk, compiler, chip, board: manifest, features, flags };
  return {
    compiler,
    archiver: path.join(toolchain, "bin", `${toolPrefix}gcc-ar`),
    appFlags: [...COMMON_FLAGS, ...shared, ...runtimeIncludes(runtimeDir, features)],
    hashedFiles: inputs,
    hashedText: [version, toolchain, SDKS["pico-sdk"].version, sdk, ...sdkInputs(context)],
    halSources: async (workDir) => rp2Sources(context, runtimeDir, workDir),
    linkerFiles: linkerFiles(context),
    linkArguments: async (input) => linkRp2(context, input),
    artifactFormat: "uf2",
    convert: async (elf) => elfToUf2(elf, chip === "rp2040" ? "rp2040" : "rp2350-arm-s"),
  };
}
