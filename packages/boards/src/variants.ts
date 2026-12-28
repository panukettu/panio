import { hz } from "@0xp/panio/hal";

import { ESP32_BASE, ESP32_S3, LX6_BASE, LX6_PADS, RISCV_BASE, matrixPins } from "./esp32.ts";
import { definePins, labelPins, range } from "./layout.ts";
import { PICO, PICO_2, PICO_W, RP2040_BUSES, RP2350_BUSES, rp2Buses, slices } from "./rp2.ts";
import type { BoardManifest, PinMap } from "./types.ts";

const ESP_USB = [ESP32_BASE.usb[0]] as const;
const MINI_BASE = {
  ...RISCV_BASE,
  phase: 2,
  clock: hz(160_000_000),
  usb: ESP_USB,
} as const;

export const ESP32_C3_SUPERMINI: BoardManifest = {
  ...MINI_BASE,
  ...matrixPins({
    labels: [...labelPins("GPIO", 0, 10), ...labelPins("GPIO", 20, 21)],
    adc: range(0, 4),
    led: 8,
    ledcChannels: 6,
    busCounts: { i2c: 1, spi: 1, uart: 2 },
  }),
  id: "esp32-c3-supermini",
  name: "ESP32-C3 SuperMini",
  mcu: "esp32c3",
  sramBytes: 409_600,
  wireless: ["wifi", "ble"],
  pinAliases: { LED: 8, SDA: 8, SCL: 9, TX: 21, RX: 20, SCK: 4, MISO: 5, MOSI: 6, SS: 7 },
};

export const ESP32_C3_OLED: BoardManifest = {
  ...ESP32_C3_SUPERMINI,
  id: "esp32-c3-oled",
  name: "ESP32-C3 OLED",
  pinAliases: { ...ESP32_C3_SUPERMINI.pinAliases, OLED_SDA: 5, OLED_SCL: 6, SDA: 5, SCL: 6 },
};

export const ESP32_C6_SUPERMINI: BoardManifest = {
  ...MINI_BASE,
  ...matrixPins({
    labels: [...labelPins("GPIO", 0, 9), ...labelPins("GPIO", 14, 23)],
    adc: range(0, 6),
    led: 15,
    ledcChannels: 6,
    busCounts: { i2c: 1, spi: 1, uart: 2 },
  }),
  id: "esp32-c6-supermini",
  name: "ESP32-C6 SuperMini",
  mcu: "esp32c6",
  sramBytes: 524_288,
  wireless: ["wifi", "ble", "zigbee", "thread"],
  pinAliases: { LED: 15, RGB_LED: 8, NEOPIXEL: 8 },
};

export const XIAO_ESP32_S3: BoardManifest = {
  ...ESP32_BASE,
  ...matrixPins({
    labels: [...labelPins("GPIO", 1, 9), { id: 21, name: "GPIO21" }, ...labelPins("GPIO", 43, 44)],
    adc: range(1, 9),
    led: 21,
    ledcChannels: 8,
    busCounts: { i2c: 2, spi: 2, uart: 3 },
  }),
  id: "xiao-esp32-s3",
  name: "Seeed Studio XIAO ESP32S3",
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
  usb: [...ESP_USB, { vid: 0x28_86, pid: 0x00_56 }],
  pinAliases: {
    D0: 1,
    D1: 2,
    D2: 3,
    D3: 4,
    D4: 5,
    D5: 6,
    D6: 43,
    D7: 44,
    D8: 7,
    D9: 8,
    D10: 9,
    A0: 1,
    A1: 2,
    A2: 3,
    A3: 4,
    A4: 5,
    A5: 6,
    A8: 7,
    A9: 8,
    A10: 9,
    SDA: 5,
    SCL: 6,
    TX: 43,
    RX: 44,
    SCK: 7,
    MISO: 8,
    MOSI: 9,
    LED: 21,
  },
};

export const ESP32_S3_N16R8: BoardManifest = {
  ...ESP32_S3,
  id: "esp32-s3-n16r8",
  name: "ESP32-S3 N16R8",
  flashBytes: 16_777_216,
  psramBytes: 8_388_608,
  usb: [
    ...ESP32_BASE.usb,
    { vid: 0x1a_86, pid: 0x55_d3 },
    { vid: 0x1a_86, pid: 0x55_d4 },
    { vid: 0x1a_86, pid: 0x75_23 },
  ],
  pinAliases: {
    LED: 48,
    RGB_LED: 48,
    CAM_XCLK: 15,
    CAM_SIOD: 4,
    CAM_SIOC: 5,
    CAM_VSYNC: 6,
    CAM_HREF: 7,
    CAM_PCLK: 13,
    CAM_Y2: 11,
    CAM_Y3: 9,
    CAM_Y4: 8,
    CAM_Y5: 10,
    CAM_Y6: 12,
    CAM_Y7: 18,
    CAM_Y8: 17,
    CAM_Y9: 16,
    SD_CMD: 38,
    SD_CLK: 39,
    SD_D0: 40,
  },
};

export const ESP32_S3_SUPERMINI: BoardManifest = {
  ...ESP32_BASE,
  ...matrixPins({
    labels: [...labelPins("GPIO", 1, 13), ...labelPins("GPIO", 43, 44), { id: 48, name: "GPIO48" }],
    adc: range(1, 10),
    led: 48,
    rgbLedPin: 48,
    ledcChannels: 8,
    busCounts: { i2c: 2, spi: 2, uart: 3 },
  }),
  id: "esp32-s3-supermini",
  name: "ESP32-S3 SuperMini",
  phase: 2,
  mcu: "esp32s3",
  arch: "xtensa-lx7",
  cores: 2,
  clock: hz(240_000_000),
  sramBytes: 524_288,
  flashBytes: 4_194_304,
  psramBytes: 2_097_152,
  halOverheadBytes: 81_920,
  toolchain: "xtensa-esp32s3-elf-gcc",
  wireless: ["wifi", "ble"],
  usb: ESP_USB,
  pinAliases: {
    SDA: 8,
    SCL: 9,
    SS: 10,
    MOSI: 11,
    SCK: 12,
    MISO: 13,
    TX: 43,
    RX: 44,
    LED: 48,
    RGB_LED: 48,
  },
};

/** ESP32-PICO-V3-02, whose GPIO6-11, GPIO16 and GPIO17 serve the flash and PSRAM in the package. */
export const M5STICKC_PLUS2: BoardManifest = {
  ...LX6_BASE,
  ...matrixPins({
    labels: [
      ...labelPins("GPIO", 0, 5),
      ...labelPins("GPIO", 12, 15),
      { id: 19, name: "GPIO19" },
      ...labelPins("GPIO", 21, 22),
      ...labelPins("GPIO", 26, 27),
      ...labelPins("GPIO", 32, 39),
    ],
    adc: range(32, 39),
    led: 19,
    ledcChannels: 8,
    // The PSRAM takes the other SPI host
    busCounts: { i2c: 2, spi: 1, uart: 2 },
    ...LX6_PADS,
    powerHoldPin: 4,
  }),
  id: "m5stickc-plus2",
  name: "M5StickC Plus2",
  flashBytes: 8_388_608,
  psramBytes: 2_097_152,
  usb: [
    { vid: 0x1a_86, pid: 0x55_d4 },
    { vid: 0x10_c4, pid: 0xea_60 },
  ],
  pinAliases: {
    LED: 19,
    IR: 19,
    BUZZER: 2,
    POWER_HOLD: 4,
    BTN_A: 37,
    BTN_B: 39,
    BTN_C: 35,
    BAT_ADC: 38,
    SDA: 32,
    SCL: 33,
    INT_SDA: 21,
    INT_SCL: 22,
    LCD_CS: 5,
    LCD_DC: 14,
    LCD_RST: 12,
    LCD_BL: 27,
    LCD_SCK: 13,
    LCD_MOSI: 15,
    MIC_CLK: 0,
    MIC_DATA: 34,
    TX: 1,
    RX: 3,
  },
};

function rp2Pins(
  buses: PinMap["buses"],
  gpio: readonly number[],
  led: number,
  onboardInputs: readonly number[] = [],
): PinMap {
  const routable = gpio.filter((id) => !onboardInputs.includes(id));
  return definePins({
    labels: gpio.map((id) => ({ id, name: `GP${id}` })),
    pwm: slices(routable),
    functions: {
      gpio,
      adc: gpio.filter((id) => id >= 26 && id <= 29),
      neopixel: routable,
      led: [led],
    },
    buses: rp2Buses(buses, routable),
  });
}

const BANK0 = range(0, 29);

export const PICO_LIPO: BoardManifest = {
  ...PICO,
  ...rp2Pins(RP2040_BUSES, BANK0, 25, [23, 24, 29]),
  id: "pico-lipo",
  name: "Pimoroni Pico LiPo 16MB",
  phase: 2,
  sdkBoard: "pimoroni_picolipo_16mb",
  flashBytes: 16_777_216,
  usb: [...PICO.usb, { vid: 0x2e_8a, pid: 0x10_03 }],
  pinAliases: { LED: 25, SDA: 4, SCL: 5, USER_SW: 23, VBUS_DETECT: 24, BAT_SENSE: 29 },
};

export const MAKER_PI_PICO_MINI_W: BoardManifest = {
  ...PICO_W,
  id: "maker-pi-pico-mini-w",
  name: "Cytron Maker Pi Pico Mini W",
  sdkBoard: "pico_w",
  pinAliases: { LED: 64, BUZZER: 18, BUTTON: 20, NEOPIXEL: 28 },
};

const FEATHER_GPIO = [
  0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 16, 18, 19, 20, 24, 25, 26, 27, 28, 29,
];

export const FEATHER_RP2040: BoardManifest = {
  ...PICO,
  ...rp2Pins(RP2040_BUSES, FEATHER_GPIO, 13, [4]),
  id: "feather-rp2040",
  name: "Adafruit Feather RP2040",
  phase: 2,
  sdkBoard: "adafruit_feather_rp2040",
  flashBytes: 8_388_608,
  usb: [...PICO.usb, { vid: 0x23_9a, pid: 0x80_f1 }, { vid: 0x23_9a, pid: 0x80_f2 }],
  pinAliases: {
    LED: 13,
    D13: 13,
    NEOPIXEL: 16,
    BUTTON: 4,
    SDA: 2,
    SCL: 3,
    TX: 0,
    RX: 1,
    SCK: 18,
    MOSI: 19,
    MISO: 20,
    A0: 26,
    A1: 27,
    A2: 28,
    A3: 29,
  },
};

export const BEETLE_RP2350: BoardManifest = {
  ...PICO_2,
  ...rp2Pins(RP2350_BUSES, [0, 1, 4, 5, 8, 9, 16, 18, 19, 25, 26, 27], 25),
  id: "beetle-rp2350",
  name: "DFRobot Beetle RP2350",
  sdkBoard: "pico2",
  flashBytes: 2_097_152,
  pinAliases: {
    LED: 25,
    TX: 0,
    RX: 1,
    SDA: 4,
    SCL: 5,
    MISO: 16,
    SCK: 18,
    MOSI: 19,
    A0: 26,
    A1: 27,
  },
};

export const WS_RP2040_ROUND: BoardManifest = {
  ...PICO,
  ...rp2Pins(RP2040_BUSES, BANK0, 25),
  id: "ws-rp2040-round",
  name: "Waveshare RP2040 LCD 1.28",
  phase: 2,
  sdkBoard: "waveshare_rp2040_lcd_1.28",
  pinAliases: {
    LED: 25,
    LCD_DC: 8,
    LCD_CS: 9,
    LCD_CLK: 10,
    LCD_DIN: 11,
    LCD_RST: 12,
    LCD_BL: 25,
    IMU_SDA: 6,
    IMU_SCL: 7,
    IMU_INT1: 23,
    IMU_INT2: 24,
    BAT_ADC: 29,
  },
};
