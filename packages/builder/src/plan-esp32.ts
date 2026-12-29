import path from "node:path";

import { type BoardManifest, getBoard, persistFlashBytes } from "#boards";

import { requirePackage } from "./cache.ts";
import { parseElf32 } from "./elf.ts";
import {
  APPLICATION_OFFSET,
  buildPartitionTable,
  elfToEspImage,
  packEsp32MergedImage,
} from "./esp-image.ts";
import { COMMON_FLAGS, boardFlags, normalizeFeatures } from "./flags.ts";
import { SDKS, TOOLCHAINS } from "./registry.ts";
import { halFiles, runtimeIncludes } from "./runtime.ts";
import type {
  BuildFeatures,
  BuildPlan,
  Elf32,
  Esp32BoardId,
  LinkInput,
  PlanContext,
  SourceGroup,
} from "./types.ts";

/** SDK builds whose flash mode matches the image headers written by esp-image, by PSRAM bus. */
type SdkVariant = "dio_qspi" | "dio_opi";
/** Serves both variants, because it leaves the PSRAM to the application. */
const BOOTLOADER = "bootloader_dio_80m.elf";
/** ESP32-S3 modules connect this much PSRAM over eight data lines, smaller chips over four. */
const OCTAL_PSRAM_BYTES = 8_388_608;

/** Early ESP32 revisions corrupt PSRAM data unless every access is compiled with a workaround. */
const LX6_PSRAM_CPU = [
  "-mfix-esp32-psram-cache-issue",
  "-mfix-esp32-psram-cache-strategy=memw",
] as const;

/** ESP-IDF headers use GNU keywords, which -std=c11 reserves for the user. */
const HAL_DEFINES = [
  "-DESP_PLATFORM",
  "-D_GNU_SOURCE",
  "-DSOC_MMU_PAGE_SIZE=CONFIG_MMU_PAGE_SIZE",
  "-DSOC_XTAL_FREQ_MHZ=CONFIG_XTAL_FREQ",
  "-Dasm=__asm__",
  "-Dtypeof=__typeof__",
] as const;

/** ESP-IDF components: directories below `include/` and archives, as far as a chip has them. */
interface ComponentSet {
  readonly headers: RegExp;
  readonly libraries: readonly string[];
}

/** What the wired HAL and the start-up code need. */
const WIRED: ComponentSet = {
  headers:
    /^(?:esp_adc|esp_common|esp_driver_\w+|esp_hw_support|esp_pm|esp_ringbuf|esp_rom|esp_system|esp_timer|freertos|hal|heap|log|newlib|riscv|soc|xtensa)\//u,
  libraries: [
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
  ],
};

const STEPPER: ComponentSet = {
  headers: /^esp_driver_gptimer\//u,
  libraries: ["esp_driver_gptimer"],
};

/** `WIRED` has the library, which the start-up code needs. */
const PSRAM: ComponentSet = { headers: /^esp_psram\//u, libraries: [] };

const CAMERA: ComponentSet = {
  headers: /^(?:espressif__esp32-camera|esp32-camera|espressif__esp_jpeg)\//u,
  libraries: ["espressif__esp32-camera"],
};

const SD: ComponentSet = {
  headers: /^(?:fatfs|sdmmc|wear_levelling|esp_partition)\//u,
  libraries: ["fatfs", "sdmmc", "esp_driver_sdmmc", "esp_driver_sdspi"],
};

const AUDIO: ComponentSet = {
  headers: /^esp_driver_i2s\//u,
  libraries: ["esp_driver_i2s"],
};

const NVS: ComponentSet = {
  headers: /^(?:esp_partition|nvs_flash)\//u,
  libraries: ["nvs_flash", "stdc++"],
};

/** Shared by Wi-Fi and BLE. */
const RADIO: ComponentSet = {
  headers: /^(?:esp_coex|esp_event|esp_partition|esp_phy|mbedtls|nvs_flash|wpa_supplicant)\//u,
  libraries: [
    "btbb",
    "esp_event",
    "esp_phy",
    "everest",
    "mbedcrypto",
    "mbedtls",
    "mbedtls_2",
    "mbedx509",
    "nvs_flash",
    "p256m",
    "phy",
    "stdc++",
  ],
};

const WIFI: ComponentSet = {
  headers:
    /^(?:esp-tls|esp_http_client|esp_netif|esp_wifi|http_parser|lwip|tcp_transport)(?:\/|$)/u,
  libraries: [
    "core",
    "esp-tls",
    "esp_http_client",
    "esp_netif",
    "esp_wifi",
    "espnow",
    "http_parser",
    "lwip",
    "mesh",
    "net80211",
    "pp",
    "smartconfig",
    "tcp_transport",
    "wapi",
    "wpa_supplicant",
  ],
};

/** The controller is `btdm_app` on C3 and S3, `ble_app` on C5 and C6. */
const BLE: ComponentSet = {
  headers: /^bt\/(?!esp_ble_mesh\/)/u,
  libraries: ["ble_app", "bt", "btdm_app"],
};

/** Classic ESP32 coexistence calls the Bluetooth controller even without the BLE host. */
const LX6_WIFI: ComponentSet = {
  headers: WIFI.headers,
  libraries: [...WIFI.libraries, "rtc", "btdm_app"],
};

export function idfLibrary(component: string) {
  if (component === "lwip") {
    return "lwip";
  }
  if (RADIO.libraries.includes(component)) {
    return "radio";
  }
  if (BLE.libraries.includes(component)) {
    return "ble";
  }
  return WIFI.libraries.includes(component) ? "wifi" : "sdk";
}

/** Start-up hooks requested by name for components that are not linked, and by Arduino. */
const UNUSED_ROOTS =
  /^(?:_Z5setupv|_Z4loopv|nvs_sec_provider_\w+|esp_system_include_coredump_init|__ubsan_include|__cx\w+_dummy)$/u;

/** Linker options that only make sense with the libraries of a component. */
const COMPONENT_OPTIONS: readonly (readonly [ComponentSet, RegExp])[] = [
  [RADIO, /mbedtls|^include_esp_phy_override$/u],
  [BLE, /^ld_include_hli_vectors_bt$/u],
];

interface Esp32Context {
  readonly board: Esp32BoardId;
  readonly flashBytes: number;
  /** `<sdk>/<chip>` */
  readonly chipDir: string;
  readonly variant: SdkVariant;
  readonly cpu: readonly string[];
  readonly defines: readonly string[];
  readonly components: readonly ComponentSet[];
  readonly features: BuildFeatures;
}

function componentSets(mcu: string, features: BuildFeatures): readonly ComponentSet[] {
  const { wifi, ble } = features;
  const wifiStack = mcu === "esp32" ? LX6_WIFI : WIFI;
  return [
    WIRED,
    ...(wifi || ble ? [RADIO] : []),
    ...(features.persist ? [NVS] : []),
    ...(wifi ? [wifiStack] : []),
    ...(ble ? [BLE] : []),
    ...peripheralComponents(features),
  ];
}

function peripheralComponents({
  stepper,
  psram,
  camera,
  sd,
  audio,
}: BuildFeatures): readonly ComponentSet[] {
  return [
    ...(stepper ? [STEPPER] : []),
    ...(psram ? [PSRAM] : []),
    ...(camera ? [CAMERA] : []),
    ...(sd ? [SD] : []),
    ...(audio ? [AUDIO] : []),
  ];
}

function sdkVariant({ mcu, psramBytes = 0 }: BoardManifest, { psram }: BuildFeatures): SdkVariant {
  const isOctal = mcu === "esp32s3" && psramBytes >= OCTAL_PSRAM_BYTES;
  return psram && isOctal ? "dio_opi" : "dio_qspi";
}

function isEsp32Board(
  manifest: BoardManifest,
): manifest is BoardManifest & { readonly id: Esp32BoardId } {
  return manifest.hal === "esp32";
}

async function readFlags({ chipDir }: Esp32Context, name: string): Promise<string[]> {
  const text = await Bun.file(path.join(chipDir, "flags", name)).text();
  return text.split(/\s+/u).filter((flag) => flag !== "");
}

/* ---- HAL archive ---- */

async function halSources(
  context: Esp32Context,
  runtimeDir: string,
  sources: readonly string[],
): Promise<readonly SourceGroup[]> {
  const includes = await readFlags(context, "includes");
  const headers = includes
    .filter((directory) => context.components.some(({ headers }) => headers.test(directory)))
    .map((directory) => path.join(context.chipDir, "include", directory));
  const system = [path.join(context.chipDir, context.variant, "include"), ...headers];
  return [
    {
      files: sources,
      flags: [
        ...COMMON_FLAGS,
        ...context.cpu,
        ...context.defines,
        ...HAL_DEFINES,
        ...runtimeIncludes(runtimeDir, context.features),
        `-I${path.join(runtimeDir, "hal-esp32")}`,
        ...(context.features.wifi ? [`-I${path.join(runtimeDir, "net")}`] : []),
        ...system.map((directory) => `-isystem${directory}`),
      ],
    },
  ];
}

/* ---- Link ---- */

/** Keeps `-u <symbol>` pairs and linker options, minus those for components left out. */
function linkOptions(flags: readonly string[], components: readonly ComponentSet[]): string[] {
  const unwanted = COMPONENT_OPTIONS.filter(([component]) => !components.includes(component));
  const isWanted = (flag: string): boolean => !unwanted.some(([, options]) => options.test(flag));
  const roots = flags
    .filter((_, index) => flags[index - 1] === "-u")
    .filter((symbol) => !UNUSED_ROOTS.test(symbol) && isWanted(symbol));
  const options = flags.filter(
    (flag) => flag.startsWith("-Wl,") && !flag.includes("--cref") && isWanted(flag),
  );
  return [...options, ...roots.flatMap((symbol) => ["-u", symbol])];
}

async function linkEsp32(
  context: Esp32Context,
  { appObject, archive, output }: LinkInput,
): Promise<readonly string[]> {
  const { chipDir, components, cpu, variant } = context;
  const libraries = components.flatMap(({ libraries }) => libraries.map((name) => `-l${name}`));
  const [flags, scripts, available] = await Promise.all([
    readFlags(context, "ld_flags"),
    readFlags(context, "ld_scripts"),
    readFlags(context, "ld_libs"),
  ]);
  return [
    ...cpu,
    "-nostartfiles",
    ...linkOptions(flags, components),
    `-L${path.join(chipDir, variant)}`,
    `-L${path.join(chipDir, "ld")}`,
    `-L${path.join(chipDir, "lib")}`,
    ...scripts,
    appObject,
    "-Wl,--start-group",
    archive,
    ...new Set(libraries).intersection(new Set(available)),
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
  const file = Bun.file(path.join(chipDir, "bin", BOOTLOADER));
  const bootloader = parseElf32(await file.bytes(), getBoard(board).arch);
  const reserved = context.features.persist ? persistFlashBytes(getBoard(board)) : 0;
  const image = elfToEspImage(application, { board, flashBytes });
  if (reserved && image.length + APPLICATION_OFFSET > flashBytes - reserved) {
    throw new Error(`the ${board} application overlaps the persisted state partition`);
  }
  return packEsp32MergedImage({
    board,
    bootloader: elfToEspImage(bootloader, { board, flashBytes }),
    partitionTable: buildPartitionTable(flashBytes, reserved),
    application: image,
  });
}

function createContext(
  manifest: BoardManifest,
  sdk: string,
  features: BuildFeatures,
): Esp32Context {
  if (!isEsp32Board(manifest)) {
    throw new Error(`${manifest.id} is not an ESP32 board`);
  }
  const { cpu, defines } = boardFlags(manifest, features);
  const { id: board, flashBytes, mcu } = manifest;
  return {
    board,
    flashBytes,
    chipDir: path.join(sdk, mcu),
    variant: sdkVariant(manifest, features),
    cpu: features.psram && mcu === "esp32" ? [...cpu, ...LX6_PSRAM_CPU] : cpu,
    defines,
    components: componentSets(mcu, features),
    features,
  };
}

export async function planEsp32({
  board,
  features: requested = {},
  runtimeDir,
  search,
}: PlanContext): Promise<BuildPlan> {
  const features = normalizeFeatures(requested);
  const manifest = getBoard(board);
  const { toolPrefix, version, id } = TOOLCHAINS[manifest.toolchain];
  const [toolchain, sdk, { inputs, sources }] = await Promise.all([
    requirePackage(id, search),
    requirePackage("esp-idf", search),
    halFiles(runtimeDir, "esp32", features),
  ]);
  const context = createContext(manifest, sdk, features);
  const shared = [...COMMON_FLAGS, ...context.cpu, ...context.defines];
  const versions = [version, toolchain, SDKS["esp-idf"].version, sdk, context.variant];
  return {
    compiler: path.join(toolchain, "bin", `${toolPrefix}gcc`),
    archiver: path.join(toolchain, "bin", `${toolPrefix}gcc-ar`),
    appFlags: [...shared, ...runtimeIncludes(runtimeDir, features)],
    hashedFiles: inputs,
    hashedText: [...versions, ...shared, ...HAL_DEFINES],
    halSources: async () => halSources(context, runtimeDir, sources),
    linkArguments: async (input) => linkEsp32(context, input),
    artifactFormat: "bin",
    convert: async (elf) => mergedImage(context, elf),
  };
}
