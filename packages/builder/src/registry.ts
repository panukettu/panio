import type { SdkId, ToolchainId } from "#boards";

import type { Download, PackageSpec, ToolchainSpec } from "./types.ts";

const ARDUINO_AVR = "https://downloads.arduino.cc/tools/avr-gcc-7.3.0-atmel3.6.1-arduino7";
const XPACK_ARM =
  "https://github.com/xpack-dev-tools/arm-none-eabi-gcc-xpack/releases/download/v15.2.1-1.1/xpack-arm-none-eabi-gcc-15.2.1-1.1";
const ESP_CROSSTOOL =
  "https://github.com/espressif/crosstool-NG/releases/download/esp-14.2.0_20251107";
const ESP_VERSION = "esp-14.2.0_20251107";

function archive(url: string, sha256: string): readonly Download[] {
  return [{ url, sha256, into: "." }];
}

/** One archive with a compiler driver per chip; `cache.ts` installs it once for all of them. */
const XTENSA_DOWNLOADS: PackageSpec["downloads"] = {
  "darwin-arm64": archive(
    `${ESP_CROSSTOOL}/xtensa-esp-elf-14.2.0_20251107-aarch64-apple-darwin.tar.gz`,
    "4f2765f2ecbeaf5de42a26277462ca0dc3f013d15fe85f1f1b2d3a69633abb70",
  ),
  "darwin-x64": archive(
    `${ESP_CROSSTOOL}/xtensa-esp-elf-14.2.0_20251107-x86_64-apple-darwin.tar.gz`,
    "26a05cecf704c660ed5eeb90737be27135fd686267c63fda0fb8b4046880b7b5",
  ),
  "linux-x64": archive(
    `${ESP_CROSSTOOL}/xtensa-esp-elf-14.2.0_20251107-x86_64-linux-gnu.tar.gz`,
    "c8aced923fe9bb8d3614212aee94b9f354f1c47992ac987f74138997212e0393",
  ),
  "linux-arm64": archive(
    `${ESP_CROSSTOOL}/xtensa-esp-elf-14.2.0_20251107-aarch64-linux-gnu.tar.gz`,
    "d290e34fcf10ac53157add3de4954d8d10b732f7b7763b7494686ada1d7a4e49",
  ),
  "win32-x64": archive(
    `${ESP_CROSSTOOL}/xtensa-esp-elf-14.2.0_20251107-x86_64-w64-mingw32.zip`,
    "b0de5062da2f05d1773d1537421134e2a7517bd74a06c3b5763b07f94e38bece",
  ),
};

function xtensaToolchain(target: "xtensa-esp32-elf" | "xtensa-esp32s3-elf"): ToolchainSpec {
  return {
    id: `${target}-gcc`,
    version: ESP_VERSION,
    kind: "toolchains",
    toolPrefix: `${target}-`,
    markers: [`bin/${target}-gcc`, `bin/${target}-gcc-ar`],
    fallbacks: ["packages/esp32/tools/esp-x32/*"],
    downloads: XTENSA_DOWNLOADS,
  };
}

export const TOOLCHAINS: Readonly<Record<ToolchainId, ToolchainSpec>> = {
  "avr-gcc": {
    id: "avr-gcc",
    version: "7.3.0-atmel3.6.1-arduino7",
    kind: "toolchains",
    toolPrefix: "avr-",
    markers: ["bin/avr-gcc", "bin/avr-gcc-ar"],
    fallbacks: ["packages/arduino/tools/avr-gcc/*", "opt/avr-gcc*"],
    downloads: {
      // The macOS build is x86_64 only and runs under Rosetta on Apple silicon
      "darwin-arm64": archive(
        `${ARDUINO_AVR}-x86_64-apple-darwin14.tar.bz2`,
        "f6ed2346953fcf88df223469088633eb86de997fa27ece117fd1ef170d69c1f8",
      ),
      "darwin-x64": archive(
        `${ARDUINO_AVR}-x86_64-apple-darwin14.tar.bz2`,
        "f6ed2346953fcf88df223469088633eb86de997fa27ece117fd1ef170d69c1f8",
      ),
      "linux-x64": archive(
        `${ARDUINO_AVR}-x86_64-pc-linux-gnu.tar.bz2`,
        "bd8c37f6952a2130ac9ee32c53f6a660feb79bee8353c8e289eb60fdcefed91e",
      ),
      "linux-arm64": archive(
        `${ARDUINO_AVR}-aarch64-pc-linux-gnu.tar.bz2`,
        "03d322b9df6da17289e9e7c6233c34a8535d9c645c19efc772ba19e56914f339",
      ),
      "win32-x64": archive(
        `${ARDUINO_AVR}-i686-w64-mingw32.zip`,
        "a54f64755fff4cb792a1495e5defdd789902a2a3503982e81b898299cf39800e",
      ),
    },
  },
  "arm-none-eabi-gcc": {
    id: "arm-none-eabi-gcc",
    version: "15.2.1-1.1",
    kind: "toolchains",
    toolPrefix: "arm-none-eabi-",
    markers: ["bin/arm-none-eabi-gcc", "bin/arm-none-eabi-gcc-ar"],
    fallbacks: ["opt/arm-none-eabi-gcc", "ArmGNUToolchain/*/arm-none-eabi"],
    downloads: {
      "darwin-arm64": archive(
        `${XPACK_ARM}-darwin-arm64.tar.gz`,
        "574082d35e49a2bcbdc355836b2a3ae5e5bb3b9456c9f5e37177db2ab4aad870",
      ),
      "darwin-x64": archive(
        `${XPACK_ARM}-darwin-x64.tar.gz`,
        "5be906a5194c3173e145a58048e5607ffff947773237802b93e55e23c415f1b6",
      ),
      "linux-x64": archive(
        `${XPACK_ARM}-linux-x64.tar.gz`,
        "da6a49ad4003944b823c6c93702a8787c922ab34bd7e918ec0eaf6933a9b1ff6",
      ),
      "linux-arm64": archive(
        `${XPACK_ARM}-linux-arm64.tar.gz`,
        "67980c7990eba7bb7ffdf39699102effd70889f5ac427be19a8c8a6c5fab2972",
      ),
      "win32-x64": archive(
        `${XPACK_ARM}-win32-x64.zip`,
        "bae6a3d1667697ce750c3b13d6d26d80973ecedc2cc87bf04869e83447fd93ea",
      ),
    },
  },
  "riscv32-esp-elf-gcc": {
    id: "riscv32-esp-elf-gcc",
    version: ESP_VERSION,
    kind: "toolchains",
    toolPrefix: "riscv32-esp-elf-",
    markers: ["bin/riscv32-esp-elf-gcc", "bin/riscv32-esp-elf-gcc-ar"],
    fallbacks: ["packages/esp32/tools/esp-rv32/*"],
    downloads: {
      "darwin-arm64": archive(
        `${ESP_CROSSTOOL}/riscv32-esp-elf-14.2.0_20251107-aarch64-apple-darwin.tar.gz`,
        "c87e17eced80e82d971508f9a01ce602155e2b801a7e7dcbe648ace0f722fe9d",
      ),
      "darwin-x64": archive(
        `${ESP_CROSSTOOL}/riscv32-esp-elf-14.2.0_20251107-x86_64-apple-darwin.tar.gz`,
        "81bf86f4bc07e3355ff0fc5f5699c0880d450d8ec74cdd6c734747d721e73994",
      ),
      "linux-x64": archive(
        `${ESP_CROSSTOOL}/riscv32-esp-elf-14.2.0_20251107-x86_64-linux-gnu.tar.gz`,
        "051403b578f5c76ab5fbadb5171ec580df7695b16657a97d27e728b92ba64854",
      ),
      "linux-arm64": archive(
        `${ESP_CROSSTOOL}/riscv32-esp-elf-14.2.0_20251107-aarch64-linux-gnu.tar.gz`,
        "b7c7ebcd109c7bcf173f541e0974d4bb563f577acfccb9e60da502be73bc6070",
      ),
      "win32-x64": archive(
        `${ESP_CROSSTOOL}/riscv32-esp-elf-14.2.0_20251107-x86_64-w64-mingw32.zip`,
        "373abecd1cdfd480b09b8659e319e636064f99fec46f635a05c5413e5f009c05",
      ),
    },
  },
  "xtensa-esp32-elf-gcc": xtensaToolchain("xtensa-esp32-elf"),
  "xtensa-esp32s3-elf-gcc": xtensaToolchain("xtensa-esp32s3-elf"),
};

const PICO_SDK_DOWNLOADS: readonly Download[] = [
  {
    url: "https://github.com/raspberrypi/pico-sdk/archive/refs/tags/2.3.1.tar.gz",
    sha256: "38d315b7091985134721cd3bb6a9656f0ef8462ec8dc7b62d5886bc7a9d275a2",
    into: ".",
  },
  // GitHub archives leave submodules out; these commits are the ones 2.3.1 pins
  {
    url: "https://github.com/hathach/tinyusb/archive/86ad6e56c1700e85f1c5678607a762cfe3aa2f47.tar.gz",
    sha256: "9f43fd2a745e2543a42ac79b99774c24155e6ef1e0d2ae3cb16ed4ffacf5c517",
    into: "lib/tinyusb",
  },
  {
    url: "https://github.com/georgerobotics/cyw43-driver/archive/055d64274b014dd7b1c2fc94d26e8a18face7124.tar.gz",
    sha256: "43de020475e71d56e4fe966958e5ca52d10143d3a507859760481943ceebd56a",
    into: "lib/cyw43-driver",
  },
  {
    url: "https://github.com/lwip-tcpip/lwip/archive/77dcd25a72509eb83f72b033d219b1d40cd8eb95.tar.gz",
    sha256: "85a09ebe68c260d4876e800220588e5a0b624266c994cc25da978210c2813f14",
    into: "lib/lwip",
  },
  {
    url: "https://github.com/bluekitchen/btstack/archive/eb0bb8b5ea6d234ccb940313b47f7a5c3b4e20ec.tar.gz",
    sha256: "17e15f0b2ef959b5805b02348fc751fc42b33abe8f37f26799e4a6584c7ec97c",
    into: "lib/btstack",
  },
];

export const SDKS: Readonly<Record<SdkId, PackageSpec>> = {
  /** Ships inside the avr-gcc archive, so both ids share one installation. */
  "avr-libc": {
    ...TOOLCHAINS["avr-gcc"],
    id: "avr-libc",
    markers: ["avr/include/avr/io.h"],
  },
  "pico-sdk": {
    id: "pico-sdk",
    version: "2.3.1",
    kind: "sdks",
    markers: [
      "src/rp2_common/pico_crt0/crt0.S",
      "lib/tinyusb/src/tusb.c",
      "lib/cyw43-driver/src/cyw43.h",
      "lib/lwip/src/core/init.c",
      "lib/btstack/src/btstack.h",
    ],
    fallbacks: [],
    downloads: { any: PICO_SDK_DOWNLOADS },
  },
  /** ESP-IDF 5.5 components as Espressif prebuilds them: static archives, headers, bootloaders. */
  "esp-idf": {
    id: "esp-idf",
    version: "5.5-9bb7aa84-v2",
    kind: "sdks",
    markers: ["esp32", "esp32c3", "esp32s3", "esp32c6", "esp32c5"].map(
      (chip) => `${chip}/flags/ld_scripts`,
    ),
    fallbacks: ["packages/esp32/tools/esp32-arduino-libs/*"],
    downloads: {
      any: archive(
        "https://github.com/espressif/arduino-esp32/releases/download/3.3.5/esp32-3.3.5-libs.tar.xz",
        "394170d0dbe2c728c8985129275baea61c61d56eb976873ce4cae197a12c0ed0",
      ),
    },
  },
};

export function downloadsFor(spec: PackageSpec): readonly Download[] {
  return spec.downloads[`${process.platform}-${process.arch}`] ?? spec.downloads["any"] ?? [];
}
