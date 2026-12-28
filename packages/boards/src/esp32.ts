import { hz } from "@0xp/panio/hal";

import { definePins, labelPins, range } from "./layout.ts";
import type { BoardManifest, BoardPwm, Esp32Chip, PinLayout, PinMap, PwmPin } from "./types.ts";

function matrixBuses(
  { i2c, spi, uart }: Esp32Chip["busCounts"],
  ids: readonly number[],
  outputs: readonly number[],
): PinLayout["buses"] {
  return {
    i2c: range(0, i2c - 1).map((id) => ({ id, pins: { i2c_sda: outputs, i2c_scl: outputs } })),
    spi: range(0, spi - 1).map((id) => ({
      id,
      pins: { spi_mosi: outputs, spi_miso: ids, spi_sck: outputs, spi_cs: outputs },
    })),
    uart: range(0, uart - 1).map((id) => ({ id, pins: { uart_tx: outputs, uart_rx: ids } })),
  };
}

function matrixPwm(outputs: readonly number[], { rgbLedPin, ledcChannels }: Esp32Chip): BoardPwm {
  const pins = outputs.map((id): [number, PwmPin] => [
    id,
    { group: id === rgbLedPin ? "RMT" : "LEDC", exactFreq: id !== rgbLedPin },
  ]);
  return {
    pins: Object.fromEntries(pins),
    ledc: { maxTimers: 4, maxChannels: ledcChannels },
  };
}

/** The GPIO matrix routes every bus signal, LEDC PWM, and RMT to any pad with an output driver. */
export function matrixPins(
  chip: Esp32Chip,
): PinMap & Pick<BoardManifest, "rgbLedPin" | "powerHoldPin"> {
  const { labels, adc, led, rgbLedPin, busCounts, inputOnly = [], noPull = [] } = chip;
  const { powerHoldPin } = chip;
  const ids = labels.map(({ id }) => id);
  const available = ids.filter((id) => id !== powerHoldPin);
  const outputs = available.filter((id) => !inputOnly.includes(id));
  const pins = definePins({
    labels,
    inputOnly,
    noPull,
    pwm: matrixPwm(outputs, chip),
    functions: { gpio: ids, adc, neopixel: outputs, led: [led] },
    buses: matrixBuses(busCounts, available, outputs),
  });
  return {
    ...pins,
    ...(rgbLedPin !== undefined && { rgbLedPin }),
    ...(powerHoldPin !== undefined && { powerHoldPin }),
  };
}

const WIFI_BASE = {
  hal: "esp32",
  sdk: "esp-idf",
  flashProtocol: "espflash",
  flashBaud: 460_800,
  halOverheadBytes: 65_536,
  wifiOverheadBytes: 65_536,
  httpOverheadBytes: 8192,
  // USB-Serial-JTAG, CP210x UART bridge
  usb: [
    { vid: 0x30_3a, pid: 0x10_01 },
    { vid: 0x10_c4, pid: 0xea_60 },
  ],
} as const;

export const ESP32_BASE = { ...WIFI_BASE, bleOverheadBytes: 49_152 } as const;

/** The original ESP32. ESP-IDF 5.5 is prebuilt without NimBLE for it, so there is no BLE. */
export const LX6_BASE = {
  ...WIFI_BASE,
  phase: 2,
  mcu: "esp32",
  arch: "xtensa-lx6",
  cores: 2,
  clock: hz(240_000_000),
  sramBytes: 327_680,
  halOverheadBytes: 81_920,
  toolchain: "xtensa-esp32-elf-gcc",
  wireless: ["wifi"],
} as const;

const LX6_INPUTS = range(34, 39);
export const LX6_PADS = { inputOnly: LX6_INPUTS, noPull: LX6_INPUTS } as const;

export const RISCV_BASE = {
  ...ESP32_BASE,
  arch: "riscv32",
  toolchain: "riscv32-esp-elf-gcc",
  cores: 1,
  flashBytes: 4_194_304,
} as const;

export const ESP32_C3: BoardManifest = {
  ...RISCV_BASE,
  ...matrixPins({
    labels: [...labelPins("GPIO", 0, 10), ...labelPins("GPIO", 18, 21)],
    // GPIO5 is on ADC2, which ESP-IDF rejects on the C3
    adc: range(0, 4),
    led: 8,
    rgbLedPin: 8,
    ledcChannels: 6,
    busCounts: { i2c: 1, spi: 1, uart: 2 },
  }),
  id: "esp32-c3",
  name: "ESP32-C3-DevKitM-1",
  phase: 1,
  mcu: "esp32c3",
  clock: hz(160_000_000),
  sramBytes: 409_600,
  wireless: ["wifi", "ble"],
  pinAliases: { LED: 8 },
};

export const ESP32_C5: BoardManifest = {
  ...RISCV_BASE,
  ...matrixPins({
    labels: [...labelPins("GPIO", 0, 14), ...labelPins("GPIO", 23, 28)],
    adc: range(1, 6),
    led: 27,
    rgbLedPin: 27,
    ledcChannels: 6,
    busCounts: { i2c: 1, spi: 1, uart: 2 },
  }),
  id: "esp32-c5",
  name: "ESP32-C5-DevKitC-1",
  phase: 2,
  mcu: "esp32c5",
  clock: hz(240_000_000),
  sramBytes: 393_216,
  // Some units ship a CH9102X bridge instead of the CP2102N
  usb: [...ESP32_BASE.usb, { vid: 0x1a_86, pid: 0x55_d4 }],
  wireless: ["wifi", "ble", "zigbee", "thread"],
  pinAliases: { LED: 27 },
};

export const ESP32_C6: BoardManifest = {
  ...RISCV_BASE,
  ...matrixPins({
    labels: [...labelPins("GPIO", 0, 13), ...labelPins("GPIO", 15, 23)],
    adc: range(0, 6),
    led: 8,
    rgbLedPin: 8,
    ledcChannels: 6,
    busCounts: { i2c: 1, spi: 1, uart: 2 },
  }),
  id: "esp32-c6",
  name: "ESP32-C6-DevKitC-1",
  phase: 2,
  mcu: "esp32c6",
  clock: hz(160_000_000),
  sramBytes: 524_288,
  wireless: ["wifi", "ble", "zigbee", "thread"],
  pinAliases: { LED: 8 },
};

export const ESP32_S3: BoardManifest = {
  ...ESP32_BASE,
  ...matrixPins({
    // GPIO35-37 carry octal PSRAM on R8 modules
    labels: [...labelPins("GPIO", 0, 21), ...labelPins("GPIO", 38, 48)],
    adc: range(1, 20),
    led: 48,
    rgbLedPin: 48,
    ledcChannels: 8,
    busCounts: { i2c: 2, spi: 2, uart: 3 },
  }),
  id: "esp32-s3",
  name: "ESP32-S3-DevKitC-1",
  phase: 2,
  mcu: "esp32s3",
  arch: "xtensa-lx7",
  cores: 2,
  clock: hz(240_000_000),
  sramBytes: 524_288,
  flashBytes: 8_388_608,
  halOverheadBytes: 81_920,
  toolchain: "xtensa-esp32s3-elf-gcc",
  wireless: ["wifi", "ble"],
  pinAliases: { LED: 48 },
};

export const ESP32: BoardManifest = {
  ...LX6_BASE,
  ...matrixPins({
    // GPIO6-11 carry the flash; the module leaves GPIO37 and GPIO38 unconnected
    labels: [
      ...labelPins("GPIO", 0, 5),
      ...labelPins("GPIO", 12, 19),
      ...labelPins("GPIO", 21, 23),
      ...labelPins("GPIO", 25, 27),
      ...labelPins("GPIO", 32, 36),
      { id: 39, name: "GPIO39" },
    ],
    // ADC2 is unusable while Wi-Fi runs
    adc: [...range(32, 36), 39],
    led: 2,
    ledcChannels: 8,
    busCounts: { i2c: 2, spi: 2, uart: 3 },
    ...LX6_PADS,
  }),
  id: "esp32",
  name: "ESP32-WROOM-32",
  flashBytes: 4_194_304,
  // CP2102, CH340 or CH9102 bridge
  usb: [
    { vid: 0x10_c4, pid: 0xea_60 },
    { vid: 0x1a_86, pid: 0x75_23 },
    { vid: 0x1a_86, pid: 0x55_d4 },
  ],
  pinAliases: { LED: 2, SDA: 21, SCL: 22, TX: 1, RX: 3, MOSI: 23, MISO: 19, SCK: 18, SS: 5 },
};
