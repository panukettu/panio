import { hz } from "@0xp/panio/hal";

import { definePins, labelPins, range } from "./layout.ts";
import type { BoardManifest, Esp32Chip, PinMap } from "./types.ts";

/** The GPIO matrix routes every bus signal, LEDC PWM, and RMT to any pad. */
export function matrixPins(chip: Esp32Chip): PinMap & Pick<BoardManifest, "rgbLedPin"> {
  const { labels, adc, led, rgbLedPin, ledcChannels, busCounts } = chip;
  const ids = labels.map(({ id }) => id);
  const pins = definePins({
    labels,
    pwm: {
      pins: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            group: id === rgbLedPin ? "RMT" : "LEDC",
            exactFreq: id !== rgbLedPin,
          },
        ]),
      ),
      ledc: { maxTimers: 4, maxChannels: ledcChannels },
    },
    functions: { gpio: ids, adc, neopixel: ids, led: [led] },
    buses: {
      i2c: range(0, busCounts.i2c - 1).map((id) => ({ id, pins: { i2c_sda: ids, i2c_scl: ids } })),
      spi: range(0, busCounts.spi - 1).map((id) => ({
        id,
        pins: { spi_mosi: ids, spi_miso: ids, spi_sck: ids, spi_cs: ids },
      })),
      uart: range(0, busCounts.uart - 1).map((id) => ({
        id,
        pins: { uart_tx: ids, uart_rx: ids },
      })),
    },
  });
  return rgbLedPin === undefined ? pins : { ...pins, rgbLedPin };
}

export const ESP32_BASE = {
  hal: "esp32",
  sdk: "esp-idf",
  flashProtocol: "espflash",
  flashBaud: 460_800,
  halOverheadBytes: 65_536,
  wifiOverheadBytes: 65_536,
  bleOverheadBytes: 49_152,
  httpOverheadBytes: 8192,
  // USB-Serial-JTAG, CP210x UART bridge
  usb: [
    { vid: 0x30_3a, pid: 0x10_01 },
    { vid: 0x10_c4, pid: 0xea_60 },
  ],
} as const;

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
