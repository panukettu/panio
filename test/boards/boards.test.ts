import { describe, expect, test } from "bun:test";

import type { BoardId } from "@0xp/panio/hal";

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

const ALL_IDS: BoardId[] = [
  "arduino-micro",
  "arduino-nano",
  "arduino-uno-v2",
  "esp32-c3",
  "esp32-c5",
  "esp32-c6",
  "esp32-s3",
  "pico",
  "pico2",
  "pico2w",
  "picow",
];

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
        pinIds.map((pinId) => ({ route: `${kind}${id}.${signal}=${pinId}`, signal, pinId })),
      ),
    ),
  );
}

function capabilitiesOf(id: BoardId, pinName: string): readonly string[] | undefined {
  return getPinByName(getBoard(id), pinName)?.capabilities;
}

describe("registry", () => {
  test("holds all 11 boards keyed by their own id", () => {
    expect([...BOARD_IDS].toSorted()).toEqual(ALL_IDS);
    for (const id of BOARD_IDS) {
      expect(getBoard(id).id).toBe(id);
    }
  });

  test("filters by phase, hal, and core count", () => {
    expect(listBoards()).toHaveLength(11);
    expect(sortedIds(listBoards({ phase: 1 }))).toEqual(["arduino-nano", "esp32-c3", "pico"]);
    expect(sortedIds(listBoards({ dualCore: true }))).toEqual([
      "esp32-s3",
      "pico",
      "pico2",
      "pico2w",
      "picow",
    ]);
    expect(sortedIds(listBoards({ hal: "esp32", dualCore: false }))).toEqual([
      "esp32-c3",
      "esp32-c5",
      "esp32-c6",
    ]);
  });

  test("narrows board ids and dual-core boards", () => {
    expect(isBoardId("pico2w")).toBe(true);
    expect(isBoardId("toString")).toBe(false);
    expect(isBoardId("esp32")).toBe(false);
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
      { id: "esp32-c3", wifi: 65_536, ble: 49_152 },
      { id: "esp32-c5", wifi: 65_536, ble: 49_152 },
      { id: "esp32-c6", wifi: 65_536, ble: 49_152 },
      { id: "esp32-s3", wifi: 65_536, ble: 49_152 },
      { id: "pico2w", wifi: 49_152, ble: 32_768 },
      { id: "picow", wifi: 49_152, ble: 32_768 },
    ]);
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
    for (const id of ["picow", "pico2w"] as const) {
      expect(getPinByName(getBoard(id), "LED")).toEqual({
        id: 64,
        name: "WL_LED",
        capabilities: ["gpio", "led"],
      });
      expect(getPinById(getBoard(id), 25)).toBeUndefined();
    }
  });
});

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
      expect(pwm.pins[15]).toEqual({ group: "slice7", channel: "B", exactFreq: true });
      expect(pwm.pins[64]).toBeUndefined();
    },
  );

  test.each(listBoards({ hal: "esp32" }))("$id separates LEDC and RGB LED output", (board) => {
    expect(board.pwm.ledc).toEqual({ maxTimers: 4, maxChannels: board.id === "esp32-s3" ? 8 : 6 });
    for (const [id, pin] of Object.entries(board.pwm.pins)) {
      const rgb = Number(id) === board.pinAliases["LED"];
      expect(pin).toEqual({ group: rgb ? "RMT" : "LEDC", exactFreq: !rgb });
    }
  });
});
