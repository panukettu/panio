import {
  BOOL,
  ERROR,
  F32,
  I32,
  U16,
  U32,
  U8,
  VOID,
  arrayPointer,
  headerOf,
  internStruct,
  resultOf,
} from "../ctypes.ts";
import type { CType, StructRegistry, StructType } from "../types.ts";
import { BYTES, CANVAS, DATA, TIME_FIELDS, TRANSFER, bytes, fieldsOf, struct } from "./structs.ts";

function record(
  structs: StructRegistry,
  name: string,
  types: Readonly<Record<string, CType>>,
): StructType {
  return internStruct(structs, "record", name, fieldsOf(types));
}

/* ---- Displays ---- */

const PANEL_PINS = { command: U8, bus: U8, sck: U8, mosi: U8, cs: U8, dc: U8, rst: U8 };

export const ST7735S = struct("st7735s", {
  canvas: CANVAS,
  freq_hz: U32,
  args: bytes(4),
  x_offset: U8,
  y_offset: U8,
  ...PANEL_PINS,
  bgr: BOOL,
  busy: BOOL,
});

export const ILI9341 = struct("ili9341", {
  canvas: CANVAS,
  freq_hz: U32,
  args: bytes(4),
  ...PANEL_PINS,
  busy: BOOL,
});

/** `tx` holds a row of the canvas, only for a panel that gets three bytes for each pixel. */
export const ILI9486 = struct("ili9486", {
  canvas: CANVAS,
  tx: DATA,
  freq_hz: U32,
  args: bytes(8),
  ...PANEL_PINS,
  command: bytes(2),
  shift16: BOOL,
  busy: BOOL,
});

/** `tx` holds eight rows of the canvas. */
export const SSD1680 = struct("ssd1680", {
  canvas: CANVAS,
  tx: DATA,
  freq_hz: U32,
  args: bytes(4),
  ...PANEL_PINS,
  busy_pin: U8,
  busy: BOOL,
});

/** What the operations of all panels keep. */
function panelOp(structs: StructRegistry) {
  return {
    data: BYTES,
    len: U16,
    step: U16,
    err: ERROR,
    result: resultOf(structs, VOID),
    phase: U8,
    settle_ms: U8,
    retries: U8,
  };
}

export function st7735sOp(structs: StructRegistry): StructType {
  return struct("st7735s_op", { ...panelOp(structs), cursor: U8, left: U8 });
}

export function ili9341Op(structs: StructRegistry): StructType {
  return struct("ili9341_op", { ...panelOp(structs), cursor: U16, left: U8 });
}

export function ili9486Op(structs: StructRegistry): StructType {
  return struct("ili9486_op", { ...panelOp(structs), x: I32, y: I32, cursor: U16, left: U8 });
}

export function ssd1680Op(structs: StructRegistry): StructType {
  return struct("ssd1680_op", { ...panelOp(structs), polls: U16 });
}

export const MAX7219 = struct("max7219", {
  rows: DATA,
  tx: DATA,
  freq_hz: U32,
  cascaded: U8,
  intensity: U8,
  bus: U8,
  sck: U8,
  mosi: U8,
  cs: U8,
  shutdown: BOOL,
  busy: BOOL,
});

export function max7219Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, VOID);
  return struct("max7219_op", { ...TRANSFER, value: U8, on: BOOL, result });
}

/* ---- Other SPI chips ---- */

export const XPT2046 = struct("xpt2046", {
  freq_hz: U32,
  threshold: U16,
  bus: U8,
  sck: U8,
  mosi: U8,
  miso: U8,
  cs: U8,
  irq: U8,
  irq_enabled: BOOL,
  busy: BOOL,
});

export function xpt2046Reading(structs: StructRegistry): StructType {
  const fields = { touched: BOOL, rawX: U16, rawY: U16, pressure: U16 };
  return record(structs, "Xpt2046Reading", fields);
}

export function xpt2046Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, xpt2046Reading(structs));
  const transfer = { ...TRANSFER, tx: bytes(3), rx: bytes(3) };
  return struct("xpt2046_op", { ...transfer, samples: bytes(8, U16), result });
}

export const RC522 = struct("rc522", {
  freq_hz: U32,
  tx: bytes(6),
  rx: bytes(6),
  bus: U8,
  sck: U8,
  mosi: U8,
  miso: U8,
  cs: U8,
  rst: U8,
  busy: BOOL,
});

export function rc522Card(structs: StructRegistry): StructType {
  const uid = { uid0: U8, uid1: U8, uid2: U8, uid3: U8 };
  return record(structs, "Rc522Card", { present: BOOL, uidLen: U8, ...uid });
}

export function rc522Op(structs: StructRegistry): StructType {
  return struct("rc522_op", {
    ...TRANSFER,
    phase: U8,
    pause_ms: U8,
    len: U8,
    exchange: U8,
    stage: U8,
    row: U8,
    polls: U8,
    is_turn: BOOL,
    result: resultOf(structs, VOID),
    card: resultOf(structs, rc522Card(structs)),
  });
}

/* ---- Clocks and memories ---- */

const ON_I2C = { bus: U8, address: U8 };

export const DS1307 = struct("ds1307", { ...ON_I2C, busy: BOOL });

export function ds1307Time(structs: StructRegistry): StructType {
  return record(structs, "Ds1307Time", TIME_FIELDS);
}

export function ds1307Reading(structs: StructRegistry): StructType {
  return record(structs, "Ds1307Reading", { ...TIME_FIELDS, halted: BOOL });
}

export function ds1307Op(structs: StructRegistry): StructType {
  return struct("ds1307_op", {
    ...TRANSFER,
    tx: bytes(9),
    rx: bytes(7),
    time: ds1307Time(structs),
    result: resultOf(structs, VOID),
    reading: resultOf(structs, ds1307Reading(structs)),
  });
}

/** What an operation keeps that moves an array in several transfers; `done` counts its bytes. */
const CHUNKS = { ...TRANSFER, tx: BYTES, rx: DATA, len: U16, done: U16, tx_flash: BOOL };

export function ds1307RamOp(structs: StructRegistry): StructType {
  const result = resultOf(structs, VOID);
  return struct("ds1307_ram_op", { ...CHUNKS, offset: U8, buf: bytes(9), result });
}

export const BM8563 = struct("bm8563", ON_I2C);

const BM8563_TIME = { year: U16, month: U8, day: U8, hour: U8, minute: U8, second: U8 };

export function bm8563Time(structs: StructRegistry): StructType {
  return record(structs, "Bm8563Time", BM8563_TIME);
}

export function bm8563Reading(structs: StructRegistry): StructType {
  const fields = { ...BM8563_TIME, dayOfWeek: U8, voltageLow: BOOL };
  return record(structs, "Bm8563Reading", fields);
}

export function bm8563Op(structs: StructRegistry): StructType {
  return struct("bm8563_op", {
    ...TRANSFER,
    tx: bytes(8),
    rx: bytes(7),
    time: bm8563Time(structs),
    result: resultOf(structs, VOID),
    reading: resultOf(structs, bm8563Reading(structs)),
  });
}

/** `buf` has room for the two bytes of an address and `buf_cap` more. */
export const AT24C32 = struct("at24c32", { buf: DATA, buf_cap: U16, ...ON_I2C, busy: BOOL });

export function at24c32Op(structs: StructRegistry): StructType {
  return struct("at24c32_op", {
    ...CHUNKS,
    address: U16,
    head: bytes(2),
    polls: U8,
    value: U8,
    result: resultOf(structs, VOID),
    byte: resultOf(structs, U8),
  });
}

/* ---- Magnetometers ---- */

export const MMC5603 = struct("mmc5603", { ...ON_I2C, ready: BOOL, busy: BOOL });

const FIELD = { xUt: F32, yUt: F32, zUt: F32 };

export function mmc5603Reading(structs: StructRegistry): StructType {
  return record(structs, "Mmc5603Reading", FIELD);
}

export function mmc5603Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, mmc5603Reading(structs));
  return struct("mmc5603_op", { ...TRANSFER, tx: bytes(2), rx: bytes(9), polls: U8, result });
}

export const MLX90393 = struct("mlx90393", { ...ON_I2C, ready: BOOL, busy: BOOL });

export function mlx90393Reading(structs: StructRegistry): StructType {
  return record(structs, "Mlx90393Reading", { ...FIELD, tempC: F32 });
}

export function mlx90393Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, mlx90393Reading(structs));
  return struct("mlx90393_op", { ...TRANSFER, tx: bytes(4), rx: bytes(9), result });
}

/* ---- Shift registers ---- */

export const SHIFT_OUT = struct("shift_out", { data: U8, clock: U8, latch: U8, lsb_first: BOOL });

export const SHIFT_IN = struct("shift_in", { data: U8, clock: U8, load: U8, lsb_first: BOOL });

/* ---- Sensors that are read register by register ---- */

export const REGS = struct("regs", { ...ON_I2C, state: U8 });

const REGS_OP = struct("regs_op", {
  err: ERROR,
  step: U8,
  retries: U8,
  polls: U8,
  address: U8,
  filled: U8,
  id: U8,
  expected: U8,
  tx: bytes(2),
  is_turn: BOOL,
});

export function regsInitOp(structs: StructRegistry): StructType {
  return struct("regs_init_op", { io: REGS_OP, result: resultOf(structs, VOID) });
}

/** What reading a sensor keeps, with room for all bytes that it sends at once. */
function readingOp(
  name: string,
  rxBytes: number,
  reading: (structs: StructRegistry) => StructType,
) {
  return (structs: StructRegistry): StructType =>
    struct(`${name}_op`, {
      io: REGS_OP,
      rx: bytes(rxBytes),
      reading: resultOf(structs, reading(structs)),
    });
}

const SIX_AXES = { ax: F32, ay: F32, az: F32, gx: F32, gy: F32, gz: F32, tempC: F32 };

export function mpu6AxisReading(structs: StructRegistry): StructType {
  return record(structs, "Mpu6AxisReading", SIX_AXES);
}

export const mpu6AxisOp = readingOp("mpu6axis", 14, mpu6AxisReading);

export const MPU9AXIS = struct("mpu9axis", { regs: REGS, adjustment: bytes(3) });

export function mpu9AxisReading(structs: StructRegistry): StructType {
  return record(structs, "Mpu9AxisReading", { ...SIX_AXES, mx: F32, my: F32, mz: F32 });
}

export const mpu9AxisOp = readingOp("mpu9axis", 22, mpu9AxisReading);

export function ft6336uReading(structs: StructRegistry): StructType {
  const fields = { touches: U8, x: U16, y: U16, x2: U16, y2: U16 };
  return record(structs, "Ft6336uReading", fields);
}

export const ft6336uOp = readingOp("ft6336u", 11, ft6336uReading);

export function adxl345Reading(structs: StructRegistry): StructType {
  return record(structs, "Adxl345Reading", { x: F32, y: F32, z: F32 });
}

export const adxl345Op = readingOp("adxl345", 6, adxl345Reading);

export function qmc5883lReading(structs: StructRegistry): StructType {
  return record(structs, "Qmc5883lReading", FIELD);
}

export const qmc5883lOp = readingOp("qmc5883l", 7, qmc5883lReading);

export function itg3205Reading(structs: StructRegistry): StructType {
  return record(structs, "Itg3205Reading", { gx: F32, gy: F32, gz: F32, tempC: F32 });
}

export const itg3205Op = readingOp("itg3205", 8, itg3205Reading);

export const BMP085 = struct("bmp085", { regs: REGS, calibration: bytes(22) });

export function bmp085Reading(structs: StructRegistry): StructType {
  return record(structs, "Bmp085Reading", { temperatureC: F32, pressurePa: U32 });
}

export const bmp085Op = readingOp("bmp085", 5, bmp085Reading);

/* ---- USB power ---- */

export const AP33772S = struct("ap33772s", { ...ON_I2C, busy: BOOL });

export function ap33772sStatus(structs: StructRegistry): StructType {
  const levels = { voltageMv: U16, currentMa: U16, tempC: U8 };
  return record(structs, "Ap33772sStatus", { ...levels, ready: BOOL, newPdo: BOOL });
}

export function ap33772sOp(structs: StructRegistry): StructType {
  return struct("ap33772s_op", {
    ...TRANSFER,
    polls: U8,
    pdo_index: U8,
    current_index: U8,
    voltage_mv: U16,
    tx: bytes(3),
    rx: bytes(26),
    result: resultOf(structs, VOID),
    status: resultOf(structs, ap33772sStatus(structs)),
    count: resultOf(structs, U8),
  });
}

/** The most that a source can offer in one message. */
export const MAX_PDOS = 7;

export function fixedPdo(structs: StructRegistry): StructType {
  return record(structs, "FixedPdo", { index: U8, voltageMv: U16, currentMa: U16 });
}

/** The result of `readCapabilities`, whose list belongs to the device without a heap. */
export function fixedPdos(structs: StructRegistry): StructType {
  return resultOf(structs, arrayPointer(fixedPdo(structs)));
}

/** `pdos` keeps the last list, which the next one replaces. */
export function fusb302(structs: StructRegistry): StructType {
  const pdos = headerOf(fixedPdo(structs));
  return struct("fusb302", { pdos, ...ON_I2C, message_id: U8, busy: BOOL });
}

export function fusb302Op(structs: StructRegistry): StructType {
  return struct("fusb302_op", {
    ...TRANSFER,
    polls: U8,
    index: U8,
    cc1: U8,
    type: U8,
    objects: U8,
    expected: U8,
    max_current_ma: U16,
    tx: bytes(16),
    rx: bytes(32),
    result: resultOf(structs, VOID),
    cc: resultOf(structs, I32),
    capabilities: fixedPdos(structs),
  });
}

export const IP236X = struct("ip236x", { ...ON_I2C, int_pin: U8, chip: U8, busy: BOOL });

export function ip236xReading(structs: StructRegistry): StructType {
  const levels = { batteryMv: U16, busMv: U16, batteryMa: U16, busMa: U16 };
  const flags = { charging: BOOL, discharging: BOOL, fastCharge: BOOL };
  return record(structs, "Ip236xReading", { ...levels, ...flags });
}

export function ip236xOp(structs: StructRegistry): StructType {
  const result = resultOf(structs, ip236xReading(structs));
  return struct("ip236x_op", { ...TRANSFER, tx: U8, rx: bytes(10), result });
}

export const SW2303 = struct("sw2303", { ...ON_I2C, busy: BOOL });

export function sw2303Reading(structs: StructRegistry): StructType {
  const fields = { busMv: U16, busMa: U16, protocol: U8, online: BOOL };
  return record(structs, "Sw2303Reading", fields);
}

export function sw2303Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, sw2303Reading(structs));
  return struct("sw2303_op", { ...TRANSFER, tx: U8, rx: bytes(4), result });
}
