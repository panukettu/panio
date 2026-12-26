import { hz } from "@0xp/panio/hal";

import { definePins, labelPins, range } from "./layout.ts";
import type { BoardManifest } from "./types.ts";

const AVR_BASE = {
  arch: "avr",
  hal: "avr",
  cores: 1,
  clock: hz(16_000_000),
  toolchain: "avr-gcc",
  sdk: "avr-libc",
  wireless: [],
} as const;

export const ARDUINO_NANO: BoardManifest = {
  ...AVR_BASE,
  ...definePins({
    labels: [...labelPins("D", 0, 13), ...labelPins("A", 14, 21, 0)],
    pwm: {
      pins: {
        3: { group: "T2", exactFreq: false },
        5: { group: "T0", exactFreq: false },
        6: { group: "T0", exactFreq: false },
        9: { group: "T1", exactFreq: true },
        10: { group: "T1", exactFreq: true },
        11: { group: "T2", exactFreq: false },
      },
    },
    functions: {
      gpio: range(0, 19),
      adc: range(14, 21),
      neopixel: [...range(0, 12), ...range(14, 19)],
      led: [13],
    },
    buses: {
      i2c: [{ id: 0, pins: { i2c_sda: [18], i2c_scl: [19] } }],
      spi: [{ id: 0, pins: { spi_mosi: [11], spi_miso: [12], spi_sck: [13], spi_cs: [10] } }],
      uart: [{ id: 0, pins: { uart_tx: [1], uart_rx: [0] } }],
    },
  }),
  id: "arduino-nano",
  name: "Arduino Nano",
  phase: 1,
  mcu: "atmega328p",
  sramBytes: 2048,
  flashBytes: 32_768,
  halOverheadBytes: 192,
  flashProtocol: "stk500v1",
  // FT232R, CH340
  usb: [
    { vid: 0x04_03, pid: 0x60_01 },
    { vid: 0x1a_86, pid: 0x75_23 },
  ],
  pinAliases: { LED: 13 },
};

export const ARDUINO_MICRO: BoardManifest = {
  ...AVR_BASE,
  ...definePins({
    labels: [
      ...labelPins("D", 0, 13),
      { id: 14, name: "MISO" },
      { id: 15, name: "SCK" },
      { id: 16, name: "MOSI" },
      { id: 17, name: "SS" },
      ...labelPins("A", 18, 23, 0),
    ],
    pwm: {
      pins: {
        3: { group: "T0", exactFreq: false },
        5: { group: "T3", exactFreq: true },
        6: { group: "T4", exactFreq: false },
        9: { group: "T1", exactFreq: true },
        10: { group: "T1", exactFreq: true },
        11: { group: "T1", exactFreq: true },
        13: { group: "T4", exactFreq: false },
      },
    },
    functions: {
      gpio: range(0, 23),
      adc: [4, 6, 8, 9, 10, 12, ...range(18, 23)],
      neopixel: [...range(0, 12), ...range(14, 23)],
      led: [13],
    },
    buses: {
      i2c: [{ id: 0, pins: { i2c_sda: [2], i2c_scl: [3] } }],
      spi: [{ id: 0, pins: { spi_mosi: [16], spi_miso: [14], spi_sck: [15], spi_cs: [17] } }],
      uart: [{ id: 0, pins: { uart_tx: [1], uart_rx: [0] } }],
    },
  }),
  id: "arduino-micro",
  name: "Arduino Micro",
  phase: 2,
  mcu: "atmega32u4",
  sramBytes: 2560,
  flashBytes: 32_768,
  halOverheadBytes: 224,
  flashProtocol: "avr109",
  flashBaud: 57_600,
  // Runtime / Caterina bootloader pairs
  usb: [
    { vid: 0x23_41, pid: 0x80_37 },
    { vid: 0x23_41, pid: 0x00_37 },
    { vid: 0x23_41, pid: 0x82_37 },
    { vid: 0x23_41, pid: 0x02_37 },
    { vid: 0x2a_03, pid: 0x80_37 },
    { vid: 0x2a_03, pid: 0x00_37 },
  ],
  pinAliases: { LED: 13, A6: 4, A7: 6, A8: 8, A9: 9, A10: 10, A11: 12 },
};

const TCA0_DIV64 = {
  group: "TCA0",
  divisor: 64,
  // avr_mega0.h switches to DIV1 below 32 steps per period.
  maxGroupHz: Math.floor(AVR_BASE.clock.hz / 64 / 32),
} as const;

export const ARDUINO_UNO_V2: BoardManifest = {
  ...AVR_BASE,
  ...definePins({
    labels: [
      ...labelPins("D", 0, 13),
      ...labelPins("A", 14, 19, 0),
      { id: 20, name: "SDA" },
      { id: 21, name: "SCL" },
      { id: 25, name: "D25" },
      { id: 32, name: "MOSI" },
      { id: 33, name: "MISO" },
      { id: 34, name: "SCK" },
    ],
    pwm: {
      pins: {
        3: { group: "TCB1", exactFreq: false, requiresPrescaler: TCA0_DIV64 },
        5: { group: "TCA0", exactFreq: true },
        6: { group: "TCB0", exactFreq: false, requiresPrescaler: TCA0_DIV64 },
        9: { group: "TCA0", exactFreq: true },
        10: { group: "TCA0", exactFreq: true },
      },
    },
    functions: {
      gpio: [...range(0, 21), 25, 32, 33, 34],
      adc: range(14, 19),
      neopixel: [...range(0, 21), 32, 33, 34],
      led: [25],
    },
    buses: {
      i2c: [{ id: 0, pins: { i2c_sda: [20], i2c_scl: [21] } }],
      // The hardware SS pad is not broken out; D10 is the shield chip-select
      spi: [{ id: 0, pins: { spi_mosi: [32], spi_miso: [33], spi_sck: [34], spi_cs: [10] } }],
      uart: [{ id: 0, pins: { uart_tx: [1], uart_rx: [0] } }],
    },
  }),
  id: "arduino-uno-v2",
  name: "Arduino Uno WiFi Rev2",
  phase: 2,
  mcu: "atmega4809",
  sramBytes: 6144,
  flashBytes: 49_152,
  halOverheadBytes: 224,
  flashProtocol: "updi",
  // mEDBG debugger
  usb: [{ vid: 0x03_eb, pid: 0x21_45 }],
  pinAliases: { LED: 25 },
};
