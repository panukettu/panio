import { expect, test } from "bun:test";
import path from "node:path";

import { type I2cBusRef, type Result, err, ok } from "@0xp/panio/hal";
import * as halSim from "@0xp/panio/hal-sim";
import * as std from "@0xp/panio/std";

import manifest from "../../package.json";

const ROOT = path.join(import.meta.dir, "../..");
const INTERNAL_MODULES = [
  "drivers/bme280-compensation",
  "font-5x7",
  "index",
  "persist",
  "types",
  "utf8",
];

/** What apps get from each subpath; other values that the module exports are for its siblings. */
const STD_MODULES: readonly (readonly [string, readonly string[]])[] = [
  ["shift", ["ShiftIn", "ShiftOut"]],
  ["jpeg", ["decodeJpegToCanvas"]],
  ["drivers/st7735s", ["ST7735S"]],
  ["drivers/max7219", ["MAX7219"]],
  ["drivers/xpt2046", ["XPT2046"]],
  ["drivers/ds1307", ["DS1307"]],
  ["drivers/bm8563", ["BM8563"]],
  ["drivers/at24c32", ["AT24C32"]],
  ["drivers/mmc5603", ["MMC5603"]],
  ["drivers/mlx90393", ["MLX90393"]],
  ["drivers/ili9341", ["ILI9341"]],
  ["drivers/ili9486", ["ILI9486"]],
  ["drivers/ft6336u", ["FT6336U"]],
  ["drivers/ssd1680", ["SSD1680"]],
  ["drivers/mpu9xxx", ["MPU6500", "MPU6886", "MPU9250", "MPU9255"]],
  ["drivers/gy85", ["ADXL345", "BMP085", "ITG3205", "QMC5883L"]],
  ["drivers/rc522", ["RC522"]],
  ["drivers/ap33772s", ["AP33772S"]],
  ["drivers/fusb302", ["FUSB302"]],
  ["drivers/chargers", ["IP2363", "IP2366", "IP2368", "IP2369", "SW2303"]],
];

test.each(STD_MODULES)(
  "@0xp/panio/std/%s and @0xp/panio/std export the same %p",
  async (...row) => {
    const [subpath, names] = row;
    const module: object = await import(`@0xp/panio/std/${subpath}`);
    for (const name of names) {
      const exported: unknown = Reflect.get(module, name);
      expect(exported).toBeFunction();
      expect(Reflect.get(std, name)).toBe(exported);
    }
  },
);

test("Every public std module has a subpath, and every subpath has a file", async () => {
  const directory = path.join(ROOT, "packages/std/src");
  const modules = await Array.fromAsync(new Bun.Glob("**/*.ts").scan(directory));
  const expected = modules
    .map((file) => file.slice(0, -".ts".length))
    .filter((name) => !INTERNAL_MODULES.includes(name))
    .map((name) => [`./std/${name}`, `./packages/std/src/${name}.ts`]);
  const subpaths = Object.entries(manifest.exports).filter(([key]) => key.startsWith("./std/"));
  expect(Object.fromEntries(subpaths)).toEqual(Object.fromEntries(expected));
});

test("hal-sim exports every virtual device", async () => {
  const directory = path.join(ROOT, "packages/hal-sim/src/devices");
  const abstractModels = ["VirtualColorPanel"];
  for await (const file of new Bun.Glob("*.ts").scan(directory)) {
    const module: object = await import(path.join(directory, file));
    const devices = Object.entries(module).filter(
      ([name]) => name.startsWith("Virtual") && !abstractModels.includes(name),
    );
    for (const [name, device] of devices) {
      expect(Reflect.get(halSim, name), name).toBe(device);
    }
  }
});

function setup() {
  const { board, sim } = halSim.createSimBoard("pico", new halSim.AutoDevices());
  const attached: string[] = [];
  sim.subscribe((event) => {
    if (event.type === "device_attached") {
      attached.push(`${event.deviceId} ${event.kind}`);
    }
  });
  const settle = async <T>(operation: Promise<T>): Promise<T> => {
    await sim.advance(1000);
    return operation;
  };
  const wiring = { sda: sim.pin("GP4"), scl: sim.pin("GP5") };
  return { board, sim, attached, settle, wiring };
}

const I2C_MODELS: readonly halSim.VirtualI2cDevice[] = [
  new halSim.VirtualAP33772S(),
  new halSim.VirtualAT24C32(),
  new halSim.VirtualBM8563(),
  new halSim.VirtualIP2363(),
  new halSim.VirtualIP2366(),
  new halSim.VirtualIP2368(),
  new halSim.VirtualIP2369(),
  new halSim.VirtualSW2303(),
  new halSim.VirtualDS1307(),
  new halSim.VirtualFT6336U(),
  new halSim.VirtualFUSB302(),
  new halSim.VirtualADXL345(),
  new halSim.VirtualBMP085(),
  new halSim.VirtualITG3205(),
  new halSim.VirtualQMC5883L(),
  new halSim.VirtualMLX90393(),
  new halSim.VirtualMMC5603(),
  new halSim.VirtualAK8963(),
  new halSim.VirtualMPU6500(),
  new halSim.VirtualMPU6886(),
  new halSim.VirtualMPU9250(),
  new halSim.VirtualMPU9255(),
];

const SPI_MODELS: readonly halSim.VirtualSpiDevice[] = [
  new halSim.VirtualILI9341({ dcPinId: 20 }),
  new halSim.VirtualILI9486({ dcPinId: 20 }),
  new halSim.VirtualMAX7219(),
  new halSim.VirtualRC522(),
  new halSim.VirtualSSD1680({ dcPinId: 20 }),
  new halSim.VirtualST7735S({ dcPinId: 20 }),
  new halSim.VirtualXPT2046(),
];

test("Every wave 1 and wave 2 model attaches to its bus", async () => {
  const { sim, attached } = setup();
  for (const model of I2C_MODELS) {
    sim.attachI2c(0, model);
  }
  for (const model of SPI_MODELS) {
    sim.attachSpi(0, model);
  }
  expect(attached).toEqual([
    ...I2C_MODELS.map(
      ({ address, kind }) => `i2c0:0x${address.toString(16).padStart(2, "0")} ${kind}`,
    ),
    ...SPI_MODELS.map(({ kind }) => `spi0 ${kind}`),
  ]);
  await sim.dispose();
});

test("The clocks, the EEPROM and the magnetometers report their states as peripherals", async () => {
  const { sim } = setup();
  const time = { year: 2026, month: 12, day: 28, hours: 2, minutes: 50, seconds: 0 };
  const field = { xUt: 1, yUt: -2, zUt: 3 };
  const [mmc5603, mlx90393] = [new halSim.VirtualMMC5603(), new halSim.VirtualMLX90393()];
  sim.attachI2c(0, new halSim.VirtualDS1307({ time }));
  sim.attachI2c(0, new halSim.VirtualBM8563({ time }));
  sim.attachI2c(0, new halSim.VirtualAT24C32());
  sim.attachI2c(0, mmc5603);
  sim.attachI2c(0, mlx90393);
  mmc5603.setField(1, -2, 3);
  mlx90393.setField(1, -2, 3, 30);
  const expected: readonly halSim.PeripheralSnapshot[] = [
    { deviceId: "i2c0:0x68", kind: "ds1307", ...time, halted: false },
    { deviceId: "i2c0:0x51", kind: "bm8563", ...time, voltageLow: false },
    { deviceId: "i2c0:0x50", kind: "at24c32", pointer: 0, isWriting: false },
    { deviceId: "i2c0:0x30", kind: "mmc5603", ...field },
    { deviceId: "i2c0:0x0c", kind: "mlx90393", ...field, tempC: 30 },
  ];
  expect(sim.snapshot().peripherals).toEqual(expected);
  await sim.dispose();
});

interface Wiring {
  readonly sda: halSim.SimPin;
  readonly scl: halSim.SimPin;
  readonly address?: number;
}

interface DetectedDriver extends std.HalDevice {
  readonly init?: () => Promise<Result<void, string>>;
  readonly read?: () => Promise<Result<unknown, string>>;
}

type DriverClass = new (bus: I2cBusRef, wiring: Wiring) => DetectedDriver;

const DETECTED: readonly (readonly [string, number, DriverClass])[] = [
  ["bm8563", 0x51, std.BM8563],
  ["mmc5603", 0x30, std.MMC5603],
  ["mlx90393", 0x0c, std.MLX90393],
  ["mlx90393", 0x0d, std.MLX90393],
  ["mlx90393", 0x0f, std.MLX90393],
  ["ft6336u", 0x38, std.FT6336U],
  ["adxl345", 0x53, std.ADXL345],
  ["adxl345", 0x1d, std.ADXL345],
  ["qmc5883l", 0x0d, std.QMC5883L],
  ["fusb302", 0x22, std.FUSB302],
  ["fusb302", 0x25, std.FUSB302],
  ["itg3205", 0x69, std.ITG3205],
];

test.each(DETECTED)("A %s at %i is detected and works", async (kind, address, Driver) => {
  const { board, sim, attached, settle, wiring } = setup();
  const driver = new Driver(board.i2c0, { ...wiring, address });
  driver.attachHal(board.hal);
  if (driver.init !== undefined) {
    expect(await settle(driver.init())).toEqual(ok(undefined));
  }
  if (driver.read !== undefined) {
    expect(await settle(driver.read())).toMatchObject({ ok: true });
  }
  expect(attached).toEqual([`i2c0:0x${address.toString(16).padStart(2, "0")} ${kind}`]);
  await sim.dispose();
});

test.each([
  ["readStatus", (sink: std.AP33772S) => sink.readStatus()],
  ["readPdoCount", (sink: std.AP33772S) => sink.readPdoCount()],
  ["requestFixed", (sink: std.AP33772S) => sink.requestFixed(1)],
] as const)("An AP33772S is detected by %s at both of its addresses", async (_name, operate) => {
  for (const address of [0x52, 0x53]) {
    const { board, sim, attached, settle, wiring } = setup();
    const sink = new std.AP33772S(board.i2c0, { ...wiring, address });
    sink.attachHal(board.hal);
    expect(await settle<Result<unknown, string>>(operate(sink))).toMatchObject({ ok: true });
    expect(attached).toEqual([`i2c0:0x${address.toString(16)} ap33772s`]);
    await sim.dispose();
  }
});

test.each([0x22, 0x25])("A FUSB302 at %i is detected by detectCc", async (address) => {
  const { board, sim, attached, settle, wiring } = setup();
  const port = new std.FUSB302(board.i2c0, { ...wiring, address });
  port.attachHal(board.hal);
  expect(await settle(port.detectCc())).toEqual(ok(1));
  expect(attached).toEqual([`i2c0:0x${address.toString(16)} fusb302`]);
  await sim.dispose();
});

test("A read of an AT24C32 attaches no PCA9685 at any of its addresses", async () => {
  const { board, sim, attached, settle, wiring } = setup();
  for (let address = 0x50; address <= 0x57; address += 1) {
    const eeprom = new std.AT24C32(board.i2c0, { ...wiring, address });
    eeprom.attachHal(board.hal);
    expect(await settle(eeprom.readByte(0x30))).toEqual(err("nack"));
  }
  expect(attached).toBeEmpty();
  await sim.dispose();
});

test("A BM8563 is detected by the time that an app reads or sets first", async () => {
  const time = { year: 2026, month: 12, day: 28, hour: 2, minute: 45, second: 0 };
  for (const operation of ["read", "set"] as const) {
    const { board, sim, attached, wiring } = setup();
    const clock = new std.BM8563(board.i2c0, wiring);
    clock.attachHal(board.hal);
    const result = operation === "read" ? await clock.read() : await clock.set(time);
    expect(result.ok).toBe(true);
    expect(attached).toEqual(["i2c0:0x51 bm8563"]);
    await sim.dispose();
  }
});

test.each([0x51, 0x52, 0x53])("A PCA9685 at %i is still detected", async (address) => {
  const { board, sim, attached, settle, wiring } = setup();
  const pwm = new std.PCA9685(board.i2c0, { ...wiring, address });
  pwm.attachHal(board.hal);
  expect(await settle(pwm.init())).toEqual(ok(undefined));
  expect(attached).toEqual([`i2c0:0x${address.toString(16)} pca9685`]);
  await sim.dispose();
});

test("The new chips share a bus with an SSD1306, MPU6050 and BME280", async () => {
  const { board, sim, attached, settle, wiring } = setup();
  const drivers = [
    new std.SSD1306(board.i2c0, { ...wiring, width: 128, height: 64 }),
    new std.MPU6050(board.i2c0, wiring),
    new std.BME280(board.i2c0, wiring),
    new std.BM8563(board.i2c0, wiring),
    new std.ADXL345(board.i2c0, wiring),
  ];
  for (const driver of drivers) {
    driver.attachHal(board.hal);
    expect(await settle<Result<void, string>>(driver.init())).toEqual(ok(undefined));
  }
  expect(attached).toEqual([
    "i2c0:0x3c ssd1306",
    "i2c0:0x68 mpu6050",
    "i2c0:0x76 bme280",
    "i2c0:0x51 bm8563",
    "i2c0:0x53 adxl345",
  ]);
  await sim.dispose();
});

test.each([
  ["a register pointer of an SW2303", 0x3c, [0x00]],
  ["a register pointer of an SW2303", 0x3c, [0x40]],
  ["an SW2303 read", 0x3c, [0x01]],
  ["an IP2368 read", 0x75, [0x31]],
  ["an AT24C32 position", 0x51, [0x02, 0x00]],
  ["an AT24C32 position", 0x52, [0x01, 0x00]],
  ["an AT24C32 position", 0x53, [0x00, 0x00]],
  ["the ID register of an AK8963", 0x0c, [0x00]],
  ["the ID register of a BMP085 or BME280 elsewhere", 0x38, [0xd0]],
  ["an address scan", 0x51, []],
  ["the clock source of an ITG3205 or RAM of a DS1307", 0x68, [0x3e, 0x01]],
] as const)("%s at %i attaches nothing", async (_name, address, bytes) => {
  const { board, sim, attached } = setup();
  const { i2c } = board.hal;
  expect(await i2c.write(board.i2c0, address, Uint8Array.from(bytes))).toEqual(err("nack"));
  expect(attached).toBeEmpty();
  await sim.dispose();
});
