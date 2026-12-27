import { type BoardSpec, type BusPinMapping, hz } from "@0xp/panio/hal";

import { definePins, labelPins, range } from "./layout.ts";
import type { BoardManifest, BoardPwm, PinLabel, PinMap } from "./types.ts";

const HEADER_PINS = [...range(0, 22), ...range(26, 28)];
const HEADER_LABELS = [...labelPins("GP", 0, 22), ...labelPins("GP", 26, 28)];
const ONBOARD_LED: PinLabel = { id: 25, name: "GP25" };
/** LED wired to CYW43 WL_GPIO0; the id sits above every RP2 GPIO number. */
const WIRELESS_LED: PinLabel = { id: 64, name: "WL_LED" };

const I2C: readonly BusPinMapping<"i2c">[] = [
  { id: 0, pins: { i2c_sda: [0, 4, 8, 12, 16, 20, 28], i2c_scl: [1, 5, 9, 13, 17, 21] } },
  { id: 1, pins: { i2c_sda: [2, 6, 10, 14, 18, 22, 26], i2c_scl: [3, 7, 11, 15, 19, 27] } },
];

const SPI: readonly BusPinMapping<"spi">[] = [
  {
    id: 0,
    pins: {
      spi_mosi: [3, 7, 19],
      spi_miso: [0, 4, 16, 20],
      spi_sck: [2, 6, 18, 22],
      spi_cs: [1, 5, 17, 21],
    },
  },
  {
    id: 1,
    pins: {
      spi_mosi: [11, 15, 27],
      spi_miso: [8, 12, 28],
      spi_sck: [10, 14, 26],
      spi_cs: [9, 13],
    },
  },
];

const RP2040_BUSES: BoardSpec["buses"] = {
  i2c: I2C,
  spi: SPI,
  uart: [
    { id: 0, pins: { uart_tx: [0, 12, 16, 28], uart_rx: [1, 13, 17] } },
    { id: 1, pins: { uart_tx: [4, 8, 20], uart_rx: [5, 9, 21] } },
  ],
};

/** RP2350 adds UART TX/RX on the CTS/RTS pins through the UART_AUX function. */
const RP2350_BUSES: BoardSpec["buses"] = {
  i2c: I2C,
  spi: SPI,
  uart: [
    {
      id: 0,
      pins: { uart_tx: [0, 2, 12, 14, 16, 18, 28], uart_rx: [1, 3, 13, 15, 17, 19] },
    },
    {
      id: 1,
      pins: { uart_tx: [4, 6, 8, 10, 20, 22, 26], uart_rx: [5, 7, 9, 11, 21, 27] },
    },
  ],
};

export function slices(ids: readonly number[]): BoardPwm {
  return {
    pins: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          group: `slice${(id >> 1) & 7}`,
          channel: (id & 1) === 0 ? "A" : "B",
          exactFreq: true,
        },
      ]),
    ),
  };
}

function gpioLedPins(buses: BoardSpec["buses"]): PinMap {
  return definePins({
    labels: [...HEADER_LABELS, ONBOARD_LED],
    pwm: slices([...HEADER_PINS, ONBOARD_LED.id]),
    functions: {
      gpio: [...HEADER_PINS, ONBOARD_LED.id],
      adc: [26, 27, 28],
      neopixel: HEADER_PINS,
      led: [ONBOARD_LED.id],
    },
    buses,
  });
}

function wirelessLedPins(buses: BoardSpec["buses"]): PinMap {
  return definePins({
    labels: [...HEADER_LABELS, WIRELESS_LED],
    pwm: slices(HEADER_PINS),
    functions: {
      gpio: [...HEADER_PINS, WIRELESS_LED.id],
      adc: [26, 27, 28],
      neopixel: HEADER_PINS,
      led: [WIRELESS_LED.id],
    },
    buses,
  });
}

const RP2_BASE = {
  hal: "rp2",
  cores: 2,
  toolchain: "arm-none-eabi-gcc",
  sdk: "pico-sdk",
  flashProtocol: "uf2-picoboot",
  halOverheadBytes: 8192,
} as const;

const RP2040_BASE = {
  ...RP2_BASE,
  mcu: "rp2040",
  arch: "cortex-m0plus",
  clock: hz(133_000_000),
  sramBytes: 270_336,
  flashBytes: 2_097_152,
  // BOOTSEL, Pico SDK CDC
  usb: [
    { vid: 0x2e_8a, pid: 0x00_03 },
    { vid: 0x2e_8a, pid: 0x00_0a },
  ],
} as const;

const RP2350_BASE = {
  ...RP2_BASE,
  mcu: "rp2350",
  arch: "cortex-m33",
  clock: hz(150_000_000),
  sramBytes: 532_480,
  flashBytes: 4_194_304,
  // BOOTSEL, Pico SDK CDC
  usb: [
    { vid: 0x2e_8a, pid: 0x00_0f },
    { vid: 0x2e_8a, pid: 0x00_09 },
  ],
} as const;

const CYW43_BASE = {
  halOverheadBytes: 12_288,
  wifiOverheadBytes: 49_152,
  bleOverheadBytes: 32_768,
  wireless: ["wifi", "ble"],
  pinAliases: { LED: WIRELESS_LED.id },
} as const;

export const PICO: BoardManifest = {
  ...RP2040_BASE,
  ...gpioLedPins(RP2040_BUSES),
  id: "pico",
  name: "Raspberry Pi Pico",
  phase: 1,
  wireless: [],
  pinAliases: { LED: ONBOARD_LED.id },
};

export const PICO_W: BoardManifest = {
  ...RP2040_BASE,
  ...CYW43_BASE,
  ...wirelessLedPins(RP2040_BUSES),
  id: "picow",
  name: "Raspberry Pi Pico W",
  phase: 2,
};

export const PICO_2: BoardManifest = {
  ...RP2350_BASE,
  ...gpioLedPins(RP2350_BUSES),
  id: "pico2",
  name: "Raspberry Pi Pico 2",
  phase: 2,
  wireless: [],
  pinAliases: { LED: ONBOARD_LED.id },
};

export const PICO_2_W: BoardManifest = {
  ...RP2350_BASE,
  ...CYW43_BASE,
  ...wirelessLedPins(RP2350_BUSES),
  id: "pico2w",
  name: "Raspberry Pi Pico 2 W",
  phase: 2,
};
