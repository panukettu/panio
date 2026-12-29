import type { BoardManifest } from "#boards";

import type { BoardFlags, BuildFeatures } from "./types.ts";

/** Applied to every C file of the runtime and the application. */
export const COMMON_FLAGS = ["-std=c11", "-Os", "-ffunction-sections", "-fdata-sections"] as const;

const RP2350_CPU = [
  "-mcpu=cortex-m33",
  "-mthumb",
  "-march=armv8-m.main+fp+dsp",
  "-mfloat-abi=softfp",
  "-mcmse",
];

/** The code generation of ESP-IDF's own objects, without what only PSRAM data needs. */
const LX6_CPU = [
  "-mlongcalls",
  "-fno-builtin-memcpy",
  "-fno-builtin-memset",
  "-fno-builtin-bzero",
  "-fno-builtin-stpcpy",
  "-fno-builtin-strncpy",
  "-fstrict-volatile-bitfields",
];

/** Capacities of `panio_rt_t`; `#compiler` sizes its SRAM report with the same numbers. */
function executorDefines({ hal, cores }: BoardManifest): readonly string[] {
  const tiny = hal === "avr";
  return [
    `-DPANIO_MAX_TASKS=${tiny ? 8 : 16}`,
    `-DPANIO_MAX_WATCHERS=${tiny ? 8 : 16}`,
    `-DPANIO_MAX_EVENTS=${tiny ? 8 : 16}`,
    `-DPANIO_MAX_TIMERS=${tiny ? 4 : 8}`,
    `-DPANIO_ISR_RING_CAP=${tiny ? 16 : 32}`,
    `-DPANIO_CORES=${cores}`,
  ];
}

function hardwareDefines(board: BoardManifest): readonly string[] {
  switch (board.hal) {
    case "avr": {
      return [`-DF_CPU=${board.clock.hz}UL`];
    }
    case "rp2": {
      return board.wireless.length > 0 ? ["-DPANIO_BOARD_CYW43=1"] : [];
    }
    case "esp32": {
      const { rgbLedPin, powerHoldPin } = board;
      return [
        ...(rgbLedPin === undefined ? [] : [`-DPANIO_ESP32_RGB_LED_PIN=${rgbLedPin}`]),
        ...(powerHoldPin === undefined ? [] : [`-DPANIO_ESP32_POWER_HOLD_PIN=${powerHoldPin}`]),
      ];
    }
    default: {
      return board.hal satisfies never;
    }
  }
}

const DEFAULT_FEATURES: Required<BuildFeatures> = {
  persist: false,
  wifi: false,
  ble: false,
  udp: false,
  http: false,
  ws: false,
  stepper: false,
  psram: false,
  camera: false,
  sd: false,
  pulse: false,
  bleCentral: false,
  audio: false,
  jpeg: false,
};

/** Adds what the requested features need themselves. */
export function normalizeFeatures(requested: BuildFeatures): Required<BuildFeatures> {
  const features = { ...DEFAULT_FEATURES, ...requested };
  features.http ||= features.ws;
  features.wifi ||= features.http || features.udp;
  features.ble ||= features.bleCentral;
  return features;
}

/** Fails when a feature needs a radio that the board does not have. */
export function requireRadios({ name, wireless }: BoardManifest, features: BuildFeatures): void {
  const needed = normalizeFeatures(features);
  for (const radio of ["wifi", "ble"] as const) {
    if (needed[radio] && !wireless.includes(radio)) {
      throw new Error(`${name} has no ${radio} radio`);
    }
  }
}

function featureDefines(features: BuildFeatures): readonly string[] {
  return Object.entries(normalizeFeatures(features))
    .filter(([, enabled]) => enabled)
    .map(([name]) => `-DPANIO_USE_${name.replace(/[A-Z]/gu, "_$&").toUpperCase()}=1`);
}

function riscvArch({ mcu }: BoardManifest): string {
  return mcu === "esp32c3" ? "rv32imc_zicsr_zifencei" : "rv32imac_zicsr_zifencei";
}

function cpuFlags(board: BoardManifest): readonly string[] {
  switch (board.arch) {
    case "avr": {
      return [`-mmcu=${board.mcu}`];
    }
    case "cortex-m0plus": {
      return ["-mcpu=cortex-m0plus", "-mthumb"];
    }
    case "cortex-m33": {
      return RP2350_CPU;
    }
    case "riscv32": {
      return [`-march=${riscvArch(board)}`, "-mabi=ilp32"];
    }
    case "xtensa-lx6": {
      return LX6_CPU;
    }
    case "xtensa-lx7": {
      return ["-mlongcalls"];
    }
    default: {
      return board.arch satisfies never;
    }
  }
}

/** The ATmega4809 ships with BOOTEND=0x02: interrupts are fetched from 0x200, reset from 0. The
 * application goes to 0x200 and the HAL's jump instruction to 0. */
const BOOT_SECTION_LINK = [
  "-Wl,-Ttext=0x200",
  "-Wl,--section-start=.panio_reset=0x0",
  "-Wl,--undefined=panio_reset",
];

export function boardFlags(board: BoardManifest, features: BuildFeatures = {}): BoardFlags {
  return {
    defines: [...executorDefines(board), ...hardwareDefines(board), ...featureDefines(features)],
    cpu: cpuFlags(board),
    link: ["-Wl,--gc-sections", ...(board.mcu === "atmega4809" ? BOOT_SECTION_LINK : [])],
  };
}
