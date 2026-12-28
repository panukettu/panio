import { describe, expect, expectTypeOf, test } from "bun:test";

import type { BoardId, UartBusRef } from "@0xp/panio/hal";
import { createSimBoard } from "@0xp/panio/hal-sim";

import {
  BOARDS,
  BOARD_IDS,
  type BoardManifest,
  getBoard,
  getPinById,
  getPinByName,
  isBoardId,
  isDualCore,
  listBoards,
} from "#boards";

interface BusRoute {
  readonly route: string;
  readonly signal: string;
  readonly pinId: number;
}

function sortedIds(boards: readonly BoardManifest[]): BoardId[] {
  return boards.map(({ id }) => id).toSorted();
}

function busRoutes(board: BoardManifest): BusRoute[] {
  return Object.entries(board.buses).flatMap(([kind, buses]) =>
    buses.flatMap(({ id, pins }) =>
      Object.entries(pins).flatMap(([signal, pinIds]: [string, readonly number[]]) =>
        pinIds.map((pinId) => ({ route: `${kind}${id}.${signal}`, signal, pinId })),
      ),
    ),
  );
}

function capabilitiesOf(id: BoardId, pinName: string): readonly string[] | undefined {
  return getPinByName(getBoard(id), pinName)?.capabilities;
}

describe("registry", () => {
  test("holds all 24 native flasher boards keyed by their own id", async () => {
    const protocol = await Bun.file(
      new URL("../../native/flasher/src/protocol.rs", import.meta.url),
    ).text();
    const boardEnum = protocol.split("pub enum Board {")[1]?.split("}")[0] ?? "";
    const ids = boardEnum.match(/(?<=serde\(rename = ")[^"]+(?="\))/gu) ?? [];
    expect(ids.toSorted()).toEqual(BOARD_IDS.toSorted());
    for (const id of BOARD_IDS) {
      expect(getBoard(id).id).toBe(id);
    }
  });

  test("filters by phase, hal, and core count", () => {
    expect(listBoards()).toHaveLength(24);
    expect(sortedIds(listBoards({ phase: 1 }))).toEqual(["arduino-nano", "esp32-c3", "pico"]);
    expect(sortedIds(listBoards({ dualCore: true }))).toEqual([
      "beetle-rp2350",
      "esp32",
      "esp32-s3",
      "esp32-s3-n16r8",
      "esp32-s3-supermini",
      "feather-rp2040",
      "m5stickc-plus2",
      "maker-pi-pico-mini-w",
      "pico",
      "pico-lipo",
      "pico2",
      "pico2w",
      "picow",
      "ws-rp2040-round",
      "xiao-esp32-s3",
    ]);
    expect(sortedIds(listBoards({ hal: "esp32", dualCore: false }))).toEqual([
      "esp32-c3",
      "esp32-c3-oled",
      "esp32-c3-supermini",
      "esp32-c5",
      "esp32-c6",
      "esp32-c6-supermini",
    ]);
  });

  test("narrows board ids and dual-core boards", () => {
    expect(isBoardId("pico2w")).toBe(true);
    expect(isBoardId("toString")).toBe(false);
    expect(isBoardId("esp32-s2")).toBe(false);
    const board = getBoard("esp32-s3");
    if (!isDualCore(board)) {
      throw new Error("esp32-s3 must be dual-core");
    }
    const cores: 2 = board.cores;
    expect(cores).toBe(2);
    expect(isDualCore(getBoard("esp32-c6"))).toBe(false);
  });
});

describe.each(Object.values(BOARDS))("$id manifest", (board) => {
  test("has unique pin ids and names", () => {
    expect(new Set(board.pins.map(({ id }) => id)).size).toBe(board.pins.length);
    expect(new Set(board.pins.map(({ name }) => name)).size).toBe(board.pins.length);
  });

  test("routes every bus signal to a pin with that capability", () => {
    const routes = busRoutes(board);
    const broken = routes.filter(
      ({ pinId, signal }) =>
        !getPinById(board, pinId)?.capabilities.some((capability) => capability === signal),
    );
    expect(broken).toEqual([]);
    expect(routes.length).toBeGreaterThan(0);
  });

  test("numbers each bus kind from zero", () => {
    for (const buses of Object.values(board.buses)) {
      expect(buses.map(({ id }) => id)).toEqual([...buses.keys()]);
      expect(buses.length).toBeGreaterThan(0);
    }
  });

  test("resolves aliases and ignores prototype keys", () => {
    for (const [alias, id] of Object.entries(board.pinAliases)) {
      expect(getPinByName(board, alias)?.id).toBe(id);
    }
    expect(getPinByName(board, "LED")?.capabilities).toContain("led");
    expect(getPinByName(board, "toString")).toBeUndefined();
    expect(getPinByName(board, "constructor")).toBeUndefined();
  });

  test("fits hal and radio overhead in sram and never sets a field to undefined", () => {
    const { halOverheadBytes, wifiOverheadBytes = 0, bleOverheadBytes = 0, sramBytes } = board;
    expect(halOverheadBytes + wifiOverheadBytes + bleOverheadBytes).toBeLessThan(sramBytes / 2);
    expect(Object.values(board)).not.toContain(undefined);
  });
});

describe("hardware facts", () => {
  test("only boards with a usable radio reserve wifi and ble memory", () => {
    const reserved = Object.values(BOARDS).flatMap(
      ({ id, wifiOverheadBytes: wifi, bleOverheadBytes: ble }) =>
        wifi === undefined && ble === undefined ? [] : [{ id, wifi, ble }],
    );
    expect(reserved.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "esp32", wifi: 65_536, ble: undefined },
      { id: "esp32-c3", wifi: 65_536, ble: 49_152 },
      { id: "esp32-c3-oled", wifi: 65_536, ble: 49_152 },
      { id: "esp32-c3-supermini", wifi: 65_536, ble: 49_152 },
      { id: "esp32-c5", wifi: 65_536, ble: 49_152 },
      { id: "esp32-c6", wifi: 65_536, ble: 49_152 },
      { id: "esp32-c6-supermini", wifi: 65_536, ble: 49_152 },
      { id: "esp32-s3", wifi: 65_536, ble: 49_152 },
      { id: "esp32-s3-n16r8", wifi: 65_536, ble: 49_152 },
      { id: "esp32-s3-supermini", wifi: 65_536, ble: 49_152 },
      { id: "m5stickc-plus2", wifi: 65_536, ble: undefined },
      { id: "maker-pi-pico-mini-w", wifi: 49_152, ble: 32_768 },
      { id: "pico2w", wifi: 49_152, ble: 32_768 },
      { id: "picow", wifi: 49_152, ble: 32_768 },
      { id: "xiao-esp32-s3", wifi: 65_536, ble: 49_152 },
    ]);
  });

  test("only Wi-Fi boards reserve web server memory", () => {
    const reserved = listBoards().filter((board) => board.httpOverheadBytes !== undefined);
    const wifi = listBoards().filter(({ wireless }) => wireless.includes("wifi"));
    expect(sortedIds(reserved)).toEqual(sortedIds(wifi));
    expect(reserved.filter(({ httpOverheadBytes = 0 }) => httpOverheadBytes <= 0)).toEqual([]);
  });

  test("arduino-nano", () => {
    expect(capabilitiesOf("arduino-nano", "D13")).toEqual(["gpio", "spi_sck", "led"]);
    expect(capabilitiesOf("arduino-nano", "A6")).toEqual(["adc"]);
    expect(capabilitiesOf("arduino-nano", "A7")).toEqual(["adc"]);
    expect(capabilitiesOf("arduino-nano", "A4")).toContain("i2c_sda");
    expect(capabilitiesOf("arduino-nano", "A5")).toContain("i2c_scl");
  });

  test("arduino-micro", () => {
    expect(capabilitiesOf("arduino-micro", "D2")).toContain("i2c_sda");
    expect(capabilitiesOf("arduino-micro", "D3")).toContain("i2c_scl");
    expect(capabilitiesOf("arduino-micro", "A4")).not.toContain("i2c_sda");
    expect(capabilitiesOf("arduino-micro", "D13")).toEqual(["gpio", "pwm", "led"]);
    expect(capabilitiesOf("arduino-micro", "SCK")).toContain("spi_sck");
    expect(getBoard("arduino-micro").usb).toContainEqual({ vid: 0x2341, pid: 0x8037 });
    expect(getBoard("arduino-micro").usb).toContainEqual({ vid: 0x2341, pid: 0x0037 });
  });

  test("pico boards drive the led from GP25, wireless ones through the radio", () => {
    for (const id of ["pico", "pico2"] as const) {
      expect(getPinByName(getBoard(id), "LED")).toEqual({
        id: 25,
        name: "GP25",
        capabilities: ["gpio", "pwm", "led"],
      });
    }
    for (const id of ["picow", "pico2w", "maker-pi-pico-mini-w"] as const) {
      expect(getPinByName(getBoard(id), "LED")).toEqual({
        id: 64,
        name: "WL_LED",
        capabilities: ["gpio", "led"],
      });
      expect(getPinById(getBoard(id), 25)).toBeUndefined();
    }
  });
});

test("ESP32-S3 SuperMini exposes its header pins and drives the RGB LED with RMT", () => {
  const board = getBoard("esp32-s3-supermini");
  expect(board).toMatchObject({
    flashBytes: 4_194_304,
    psramBytes: 2_097_152,
    rgbLedPin: 48,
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
  });
  expect(board.usb).toEqual([{ vid: 0x303a, pid: 0x1001 }]);
  expect(board.pins.map(({ id }) => id)).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 43, 44, 48,
  ]);
  const analog = board.pins.filter((pin) => pin.capabilities.includes("adc"));
  expect(analog.map(({ id }) => id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(board.pwm.pins[48]?.group).toBe("RMT");
});

test("N16R8 resolves the Freenove camera and 1-bit SDMMC pins", () => {
  const { board } = createSimBoard("esp32-s3-n16r8");
  const aliases = {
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
  };
  for (const [alias, id] of Object.entries(aliases)) {
    expect(board.pins[alias], alias).toMatchObject({ id, name: `GPIO${id}` });
  }
});

describe("classic ESP32", () => {
  const INPUT_ONLY = ["GPIO34", "GPIO35", "GPIO36", "GPIO37", "GPIO38", "GPIO39"];

  test.each([
    ["esp32", ["GPIO34", "GPIO35", "GPIO36", "GPIO39"]],
    ["m5stickc-plus2", INPUT_ONLY],
  ] as const)("%s gives GPIO34 to GPIO39 neither outputs nor pulls", (id, expected) => {
    const { pins } = getBoard(id);
    const limited = pins.filter(({ inputOnly, noPull }) => inputOnly || noPull);
    expect(limited).toEqual(
      expected.map((name) => ({
        id: Number(name.slice(4)),
        name,
        capabilities: ["gpio", "adc", "spi_miso", "uart_rx"],
        inputOnly: true,
        noPull: true,
      })),
    );
    expect(capabilitiesOf(id, "GPIO33")).toEqual([
      "gpio",
      "pwm",
      "adc",
      "i2c_sda",
      "i2c_scl",
      "spi_mosi",
      "spi_miso",
      "spi_sck",
      "spi_cs",
      "uart_tx",
      "uart_rx",
      "neopixel",
    ]);
  });

  test("other boards have no limited pads", () => {
    const limited = listBoards().filter(({ pins }) => pins.some((pin) => pin.inputOnly));
    expect(sortedIds(limited)).toEqual(["esp32", "m5stickc-plus2"]);
  });

  test("pins of the flash and PSRAM stay hidden", () => {
    const ids = (id: BoardId) => getBoard(id).pins.map((pin) => pin.id);
    expect(ids("esp32")).toEqual([
      0, 1, 2, 3, 4, 5, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33, 34, 35, 36,
      39,
    ]);
    expect(ids("m5stickc-plus2")).toEqual([
      0, 1, 2, 3, 4, 5, 12, 13, 14, 15, 19, 21, 22, 26, 27, 32, 33, 34, 35, 36, 37, 38, 39,
    ]);
  });

  test("only the M5StickC Plus2 has to hold its own power", () => {
    const held = listBoards().filter(({ powerHoldPin }) => powerHoldPin !== undefined);
    expect(held.map(({ id, powerHoldPin }) => [id, powerHoldPin])).toEqual([["m5stickc-plus2", 4]]);
    expect(getPinByName(getBoard("m5stickc-plus2"), "POWER_HOLD")).toEqual({
      id: 4,
      name: "GPIO4",
      capabilities: ["gpio"],
    });
  });

  test("the M5StickC Plus2 leaves one SPI host to the PSRAM", () => {
    const { board } = createSimBoard("m5stickc-plus2");
    expectTypeOf(board.spi1).toEqualTypeOf<undefined>();
    expect(board.spi1).toBeUndefined();
    expect(createSimBoard("esp32").board.spi1.id).toBe(1);
  });
});

describe("ESP32 variants", () => {
  test("N16R8 supports native USB, CP210x and WCH bridges", () => {
    expect(getBoard("esp32-s3-n16r8").usb).toEqual([
      { vid: 0x303a, pid: 0x1001 },
      { vid: 0x10c4, pid: 0xea60 },
      { vid: 0x1a86, pid: 0x55d3 },
      { vid: 0x1a86, pid: 0x55d4 },
      { vid: 0x1a86, pid: 0x7523 },
    ]);
  });

  test("N16R8 reports separate PSRAM without changing the S3 SRAM or pins", () => {
    const board = getBoard("esp32-s3-n16r8");
    expect(board.psramBytes).toBe(8_388_608);
    expect(board.sramBytes).toBe(524_288);
    expect(board.pins).toEqual(getBoard("esp32-s3").pins);
    expect(board.rgbLedPin).toBe(48);
    expect(getPinByName(board, "RGB_LED")?.id).toBe(48);
  });

  test.each([
    ["esp32-c3-supermini", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 21], 8],
    ["esp32-c3-oled", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 21], 8],
    [
      "esp32-c6-supermini",
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23],
      15,
    ],
    ["xiao-esp32-s3", [1, 2, 3, 4, 5, 6, 7, 8, 9, 21, 43, 44], 21],
  ] as const)("%s exposes its GPIOs and a plain LED", (id, pins, led) => {
    const board = getBoard(id);
    expect(board.pins.map((pin) => pin.id)).toEqual([...pins]);
    expect(getPinByName(board, "LED")?.id).toBe(led);
    expect(board.rgbLedPin).toBeUndefined();
  });

  test("the C3 OLED aliases its display bus as the default I2C bus", () => {
    const board = getBoard("esp32-c3-oled");
    expect(getPinByName(board, "OLED_SDA")).toEqual(getPinByName(board, "SDA"));
    expect(getPinByName(board, "OLED_SCL")).toEqual(getPinByName(board, "SCL"));
    expect(board.pinAliases).toMatchObject({ SDA: 5, SCL: 6 });
  });
});

describe("RP2 variants", () => {
  test.each([
    ["pico-lipo", "pimoroni_picolipo_16mb", 16_777_216],
    ["maker-pi-pico-mini-w", "pico_w", 2_097_152],
    ["feather-rp2040", "adafruit_feather_rp2040", 8_388_608],
    ["beetle-rp2350", "pico2", 2_097_152],
    ["ws-rp2040-round", "waveshare_rp2040_lcd_1.28", 2_097_152],
  ] as const)("%s uses the matching SDK header and flash capacity", (id, sdkBoard, flashBytes) => {
    expect(getBoard(id)).toMatchObject({ sdkBoard, flashBytes });
  });

  test("RP2 USB identities distinguish RP2350 CDC and Pico LiPo devices", () => {
    expect(getBoard("beetle-rp2350").usb).toEqual(getBoard("pico2").usb);
    expect(getBoard("pico-lipo").usb).toEqual([
      { vid: 0x2e8a, pid: 0x0003 },
      { vid: 0x2e8a, pid: 0x000a },
      { vid: 0x2e8a, pid: 0x1003 },
    ]);
  });

  test.each(["pico-lipo", "ws-rp2040-round"] as const)("%s exposes GP0 through GP29", (id) => {
    expect(getBoard(id).pins.map((pin) => pin.name)).toEqual(
      Array.from({ length: 30 }, (_, pin) => `GP${pin}`),
    );
    expect(capabilitiesOf(id, "GP29")).toContain("adc");
  });
});

test.each([
  ["feather-rp2040", 24, ["i2c0.i2c_sda", "spi1.spi_miso", "uart1.uart_tx"]],
  ["feather-rp2040", 25, ["i2c0.i2c_scl", "spi1.spi_cs", "uart1.uart_rx"]],
  ["feather-rp2040", 29, ["i2c0.i2c_scl", "spi1.spi_cs", "uart0.uart_rx"]],
  ["ws-rp2040-round", 22, ["i2c1.i2c_sda", "spi0.spi_sck"]],
  ["ws-rp2040-round", 23, ["i2c1.i2c_scl", "spi0.spi_mosi"]],
  ["beetle-rp2350", 25, ["i2c0.i2c_scl", "spi1.spi_cs", "uart1.uart_rx"]],
] as const)("%s routes GP%i to the correct bus signals", (id, pin, expected) => {
  const routes = busRoutes(getBoard(id)).filter(({ pinId }) => pinId === pin);
  expect(routes.map(({ route }) => route).toSorted()).toEqual([...expected]);
});

test.each([
  ["pico-lipo", "USER_SW", 23, ["gpio"]],
  ["pico-lipo", "VBUS_DETECT", 24, ["gpio"]],
  ["pico-lipo", "BAT_SENSE", 29, ["gpio", "adc"]],
  ["feather-rp2040", "BUTTON", 4, ["gpio"]],
] as const)("%s limits %s to its input capabilities", (id, alias, pin, caps) => {
  const board = getBoard(id);
  expect(getPinByName(board, alias)).toEqual({
    id: pin,
    name: `GP${pin}`,
    capabilities: [...caps],
  });
  expect(busRoutes(board).some(({ pinId }) => pinId === pin)).toBe(false);
});

test.each([
  [
    "feather-rp2040",
    [0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 16, 18, 19, 20, 24, 25, 26, 27, 28, 29],
  ],
  ["beetle-rp2350", [0, 1, 4, 5, 8, 9, 16, 18, 19, 25, 26, 27]],
] as const)("%s limits PWM and ADC to its exposed pins", (id, exposed) => {
  const board = getBoard(id);
  const ids: readonly number[] = exposed;
  expect(board.pins.map((pin) => pin.id)).toEqual([...ids]);
  const pwm = id === "feather-rp2040" ? ids.filter((pin) => pin !== 4) : ids;
  expect(Object.keys(board.pwm.pins).map(Number)).toEqual([...pwm]);
  const analog = board.pins.filter((pin) => pin.capabilities.includes("adc"));
  expect(analog.map((pin) => pin.id)).toEqual(ids.filter((pin) => pin >= 26));
});

test.each([
  "esp32-c3",
  "esp32-c3-supermini",
  "esp32-c3-oled",
  "esp32-c5",
  "esp32-c6",
  "esp32-c6-supermini",
  "m5stickc-plus2",
] as const)("%s has two typed simulator UARTs", (id) => {
  const { board } = createSimBoard(id);
  expectTypeOf(board.uart1).toEqualTypeOf<UartBusRef<1>>();
  expectTypeOf(board.uart2).toEqualTypeOf<undefined>();
  expect(board.uart1.id).toBe(1);
  expect(board.uart2).toBeUndefined();
});

test.each(["esp32", "esp32-s3", "xiao-esp32-s3", "esp32-s3-n16r8", "esp32-s3-supermini"] as const)(
  "%s has three typed simulator UARTs",
  (id) => {
    const { board } = createSimBoard(id);
    expectTypeOf(board.uart2).toEqualTypeOf<UartBusRef<2>>();
    expect(board.uart2.id).toBe(2);
  },
);

describe("PWM resources", () => {
  test("Uno v2 D3 and D6 require the TCA0 DIV64 clock shared by D5, D9 and D10", () => {
    const { pins } = getBoard("arduino-uno-v2").pwm;
    for (const id of [3, 6]) {
      expect(pins[id]?.requiresPrescaler).toEqual({ group: "TCA0", divisor: 64, maxGroupHz: 7812 });
    }
    for (const id of [5, 9, 10]) {
      expect(pins[id]?.group).toBe("TCA0");
      expect(pins[id]?.requiresPrescaler).toBeUndefined();
    }
  });

  test.each(listBoards())("$id describes exactly its PWM pins", (board) => {
    const ids = board.pins.filter((pin) => pin.capabilities.includes("pwm")).map(({ id }) => id);
    expect(Object.keys(board.pwm.pins).map(Number)).toEqual(ids.toSorted((a, b) => a - b));
  });

  test.each([
    ["arduino-nano", { 3: "T2", 5: "T0", 6: "T0", 9: "T1", 10: "T1", 11: "T2" }, [9, 10]],
    [
      "arduino-micro",
      { 3: "T0", 5: "T3", 6: "T4", 9: "T1", 10: "T1", 11: "T1", 13: "T4" },
      [5, 9, 10, 11],
    ],
    ["arduino-uno-v2", { 3: "TCB1", 5: "TCA0", 6: "TCB0", 9: "TCA0", 10: "TCA0" }, [5, 9, 10]],
  ] as const)("%s identifies exact frequency outputs and shared timers", (id, groups, exact) => {
    const pins = Object.entries(getBoard(id).pwm.pins);
    expect(Object.fromEntries(pins.map(([id, pin]) => [id, pin.group]))).toEqual(groups);
    expect(pins.filter(([, pin]) => pin.exactFreq).map(([id]) => Number(id))).toEqual([...exact]);
  });

  test.each(listBoards({ hal: "rp2" }))(
    "$id exposes shared slices and repeated channels",
    ({ pwm }) => {
      expect(pwm.pins[0]).toEqual({ group: "slice0", channel: "A", exactFreq: true });
      expect(pwm.pins[16]).toEqual(pwm.pins[0]);
      expect(pwm.pins[1]).toEqual({ group: "slice0", channel: "B", exactFreq: true });
      expect(pwm.pins[27]).toEqual({ group: "slice5", channel: "B", exactFreq: true });
      expect(pwm.pins[64]).toBeUndefined();
    },
  );

  test.each(listBoards({ hal: "esp32" }))("$id separates LEDC and RGB LED output", (board) => {
    const maxChannels = isDualCore(board) ? 8 : 6;
    expect(board.pwm.ledc).toEqual({ maxTimers: 4, maxChannels });
    for (const [id, pin] of Object.entries(board.pwm.pins)) {
      const rgb = Number(id) === board.rgbLedPin;
      expect(pin).toEqual({ group: rgb ? "RMT" : "LEDC", exactFreq: !rgb });
    }
  });
});
