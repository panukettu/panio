import { BOOL, I16, I32, U16, U8, resultOf } from "../ctypes.ts";
import type {
  Device,
  MethodSpec,
  ParamSpec,
  ScalarType,
  StructRegistry,
  StructType,
} from "../types.ts";
import { type Methods, method, operation, params } from "./specs.ts";
import {
  adxl345Op,
  adxl345Reading,
  ap33772sOp,
  ap33772sStatus,
  at24c32Op,
  bm8563Op,
  bm8563Reading,
  bm8563Time,
  bmp085Op,
  bmp085Reading,
  ds1307Op,
  ds1307Reading,
  ds1307Time,
  fixedPdos,
  ft6336uOp,
  ft6336uReading,
  fusb302Op,
  ili9341Op,
  ili9486Op,
  ip236xOp,
  ip236xReading,
  itg3205Op,
  itg3205Reading,
  max7219Op,
  mlx90393Op,
  mlx90393Reading,
  mmc5603Op,
  mmc5603Reading,
  mpu6AxisOp,
  mpu6AxisReading,
  mpu9AxisOp,
  mpu9AxisReading,
  qmc5883lOp,
  qmc5883lReading,
  rc522Card,
  rc522Op,
  regsInitOp,
  ssd1680Op,
  st7735sOp,
  sw2303Op,
  sw2303Reading,
  xpt2046Op,
  xpt2046Reading,
} from "./wave-structs.ts";

type MethodsOf = (structs: StructRegistry) => Methods;
type StructOf = (structs: StructRegistry) => StructType;

/** A read without arguments, whose outcome is the `resultField` of the operation. */
function reading(
  structs: StructRegistry,
  fn: string,
  op: StructType,
  value: StructType | ScalarType,
  resultField = "result",
): MethodSpec {
  return { ...method(fn, {}, resultOf(structs, value)), op, resultField };
}

/* ---- Displays ---- */

function panel(stem: string, op: StructOf): MethodsOf {
  return (structs) => ({
    init: operation(structs, op(structs), `panio_${stem}_init`),
    flush: operation(structs, op(structs), `panio_${stem}_flush`),
  });
}

function ili9486Methods(structs: StructRegistry): Methods {
  const region = { x: I32, y: I32 };
  return {
    ...panel("ili9486", ili9486Op)(structs),
    flushRegion: operation(structs, ili9486Op(structs), "panio_ili9486_flush_region", region),
  };
}

function ssd1680Methods(structs: StructRegistry): Methods {
  return {
    ...panel("ssd1680", ssd1680Op)(structs),
    sleep: operation(structs, ssd1680Op(structs), "panio_ssd1680_sleep"),
  };
}

function max7219Methods(structs: StructRegistry): Methods {
  const op = max7219Op(structs);
  return {
    init: operation(structs, op, "panio_max7219_init"),
    flush: operation(structs, op, "panio_max7219_flush"),
    setIntensity: operation(structs, op, "panio_max7219_set_intensity", { value: U8 }),
    setShutdown: operation(structs, op, "panio_max7219_set_shutdown", { on: BOOL }),
    setRow: method("panio_max7219_set_row", { module: U8, row: U8, bits: U8 }),
    setPixel: method("panio_max7219_set_pixel", { x: I16, y: I16, on: BOOL }),
    clear: method("panio_max7219_clear"),
  };
}

/* ---- Other SPI chips ---- */

function xpt2046Methods(structs: StructRegistry): Methods {
  const value = xpt2046Reading(structs);
  return { read: reading(structs, "panio_xpt2046_read", xpt2046Op(structs), value) };
}

function rc522Methods(structs: StructRegistry): Methods {
  const op = rc522Op(structs);
  return {
    init: operation(structs, op, "panio_rc522_init"),
    readUid: reading(structs, "panio_rc522_read_uid", op, rc522Card(structs), "card"),
  };
}

/* ---- Clocks and memories ---- */

/** `readRam` and `writeRam` move arrays and are lowered separately. */
function ds1307Methods(structs: StructRegistry): Methods {
  const op = ds1307Op(structs);
  return {
    read: reading(structs, "panio_ds1307_read", op, ds1307Reading(structs), "reading"),
    set: operation(structs, op, "panio_ds1307_set", { time: ds1307Time(structs) }),
  };
}

function bm8563Methods(structs: StructRegistry): Methods {
  const op = bm8563Op(structs);
  return {
    init: operation(structs, op, "panio_bm8563_init"),
    read: reading(structs, "panio_bm8563_read", op, bm8563Reading(structs), "reading"),
    set: operation(structs, op, "panio_bm8563_set", { time: bm8563Time(structs) }),
  };
}

/** `read` and `write` move arrays and are lowered separately. */
function at24c32Methods(structs: StructRegistry): Methods {
  const op = at24c32Op(structs);
  const address = { address: U16 };
  return {
    readByte: {
      ...method("panio_at24c32_read_byte", address, resultOf(structs, U8)),
      op,
      resultField: "byte",
    },
    writeByte: operation(structs, op, "panio_at24c32_write_byte", { ...address, value: U8 }),
  };
}

/* ---- Sensors ---- */

function mmc5603Methods(structs: StructRegistry): Methods {
  const value = mmc5603Reading(structs);
  return { read: reading(structs, "panio_mmc5603_read", mmc5603Op(structs), value) };
}

function mlx90393Methods(structs: StructRegistry): Methods {
  const value = mlx90393Reading(structs);
  return { read: reading(structs, "panio_mlx90393_read", mlx90393Op(structs), value) };
}

interface SensorSpec {
  readonly init: string;
  readonly read: string;
  readonly op: StructOf;
  readonly value: StructOf;
}

function sensor({ init, read, op, value }: SensorSpec): MethodsOf {
  return (structs) => ({
    init: operation(structs, regsInitOp(structs), init),
    read: reading(structs, read, op(structs), value(structs), "reading"),
  });
}

function sensorOf(stem: string, op: StructOf, value: StructOf): MethodsOf {
  return sensor({ init: `panio_${stem}_init`, read: `panio_${stem}_read`, op, value });
}

/** Both chips give their readings in the same registers. */
function nineAxes(init: string): MethodsOf {
  return sensor({ init, read: "panio_mpu9250_read", op: mpu9AxisOp, value: mpu9AxisReading });
}

/* ---- Shift registers ---- */

/** `write` and `read` move arrays and are lowered separately. */
const SHIFT_OUT_METHODS: Methods = {
  writeByte: method("panio_shift_out_write_byte", { value: U8 }),
};

const SHIFT_IN_METHODS: Methods = {
  readByte: method("panio_shift_in_read_byte", {}, U8),
};

/* ---- USB power ---- */

function ap33772sMethods(structs: StructRegistry): Methods {
  const op = ap33772sOp(structs);
  const current: ParamSpec = { name: "current_index", type: U8, fallback: "15" };
  const status = ap33772sStatus(structs);
  return {
    readStatus: reading(structs, "panio_ap33772s_read_status", op, status, "status"),
    readPdoCount: reading(structs, "panio_ap33772s_read_pdo_count", op, U8, "count"),
    requestFixed: {
      ...operation(structs, op, "panio_ap33772s_request_fixed"),
      params: [...params({ pdo_index: U8 }), current],
    },
    requestPps: {
      ...operation(structs, op, "panio_ap33772s_request_pps"),
      params: [...params({ pdo_index: U8, voltage_mv: U16 }), current],
    },
  };
}

function fusb302Methods(structs: StructRegistry): Methods {
  const op = fusb302Op(structs);
  const request = { index: U8, max_current_ma: U16 };
  return {
    init: operation(structs, op, "panio_fusb302_init"),
    detectCc: reading(structs, "panio_fusb302_detect_cc", op, I32, "cc"),
    readCapabilities: {
      ...method("panio_fusb302_read_capabilities", {}, fixedPdos(structs)),
      op,
      resultField: "capabilities",
    },
    requestPdo: operation(structs, op, "panio_fusb302_request_pdo", request),
  };
}

function ip236xMethods(structs: StructRegistry): Methods {
  const value = ip236xReading(structs);
  return { read: reading(structs, "panio_ip236x_read", ip236xOp(structs), value) };
}

function sw2303Methods(structs: StructRegistry): Methods {
  const value = sw2303Reading(structs);
  return { read: reading(structs, "panio_sw2303_read", sw2303Op(structs), value) };
}

export const WAVE_METHODS = {
  ST7735S: panel("st7735s", st7735sOp),
  MAX7219: max7219Methods,
  XPT2046: xpt2046Methods,
  DS1307: ds1307Methods,
  BM8563: bm8563Methods,
  AT24C32: at24c32Methods,
  MMC5603: mmc5603Methods,
  MLX90393: mlx90393Methods,
  ShiftOut: () => SHIFT_OUT_METHODS,
  ShiftIn: () => SHIFT_IN_METHODS,
  ILI9341: panel("ili9341", ili9341Op),
  ILI9486: ili9486Methods,
  SSD1680: ssd1680Methods,
  MPU6500: sensorOf("mpu6500", mpu6AxisOp, mpu6AxisReading),
  MPU6886: sensorOf("mpu6886", mpu6AxisOp, mpu6AxisReading),
  MPU9250: nineAxes("panio_mpu9250_init"),
  MPU9255: nineAxes("panio_mpu9255_init"),
  FT6336U: sensorOf("ft6336u", ft6336uOp, ft6336uReading),
  ADXL345: sensorOf("adxl345", adxl345Op, adxl345Reading),
  QMC5883L: sensorOf("qmc5883l", qmc5883lOp, qmc5883lReading),
  ITG3205: sensorOf("itg3205", itg3205Op, itg3205Reading),
  BMP085: sensorOf("bmp085", bmp085Op, bmp085Reading),
  RC522: rc522Methods,
  AP33772S: ap33772sMethods,
  FUSB302: fusb302Methods,
  IP2368: ip236xMethods,
  IP2366: ip236xMethods,
  IP2363: ip236xMethods,
  IP2369: ip236xMethods,
  SW2303: sw2303Methods,
} satisfies Partial<Record<Device["kind"], MethodsOf>>;

type WaveKind = keyof typeof WAVE_METHODS;

export type WaveDevice = Extract<Device, { readonly kind: WaveKind }>;

export function isWaveDevice(device: Device): device is WaveDevice {
  return Object.hasOwn(WAVE_METHODS, device.kind);
}
