import {
  BOOL,
  ERROR,
  F32,
  I16,
  SIZE,
  U16,
  U32,
  U8,
  VOID,
  internStruct,
  resultOf,
} from "../ctypes.ts";
import type { ArrayType, CType, Field, PointerType, StructRegistry, StructType } from "../types.ts";

/** `init` is copied into the transmit buffer, which must hold it even for narrow panels. */
export const SSD1306_MIN_TX = 27;

function struct(name: string, fields: Readonly<Record<string, CType>>): StructType {
  const list = Object.entries(fields).map(([field, type]): Field => ({ name: field, type }));
  return { kind: "struct", role: "record", name: `panio_${name}_t`, fields: list };
}

function pointer(declaration: string): PointerType {
  return { kind: "pointer", declaration };
}

function bytes(length: number, element: CType = U8): ArrayType {
  return { kind: "array", element, length };
}

const DATA = pointer("uint8_t *$");
const RT = pointer("panio_rt_t *$");

export const CANVAS = struct("canvas", { data: DATA, width: I16, height: I16, mono1: BOOL });

export const LED = struct("led", { pin: U8, active_low: BOOL, on: BOOL, pwm_active: BOOL });

export const BUTTON = struct("button", {
  rt: RT,
  emit: pointer("void (*$)(uint8_t event)"),
  last_ms: U32,
  debounce_ms: U16,
  long_press_ms: U16,
  pin: U8,
  task: U8,
  phase: U8,
  active_low: BOOL,
  pressed: BOOL,
  has_event: BOOL,
});

export const NEOPIXEL = struct("neopixel", {
  pixels: DATA,
  count: U16,
  pin: U8,
  order: U8,
  channels: U8,
});

export const SSD1306 = struct("ssd1306", { canvas: CANVAS, tx: DATA, bus: U8, address: U8 });

export const ST7789 = struct("st7789", {
  canvas: CANVAS,
  freq_hz: U32,
  x_offset: U16,
  y_offset: U16,
  args: bytes(4),
  command: U8,
  bus: U8,
  mode: U8,
  sck: U8,
  mosi: U8,
  cs: U8,
  dc: U8,
  rst: U8,
  bl: U8,
});

export const BME280 = struct("bme280", {
  t1: U16,
  t2: I16,
  t3: I16,
  p1: U16,
  p2_9: bytes(8, I16),
  h2: I16,
  h4: I16,
  h5: I16,
  h1: U8,
  h3: U8,
  h6: { kind: "scalar", name: "i8" },
  bus: U8,
  address: U8,
  ready: BOOL,
  tx: bytes(8),
  rx: bytes(33),
});

export const NEOPIXEL_OP = struct("neopixel_op", { started: BOOL });

export function ssd1306Op(structs: StructRegistry): StructType {
  const result = resultOf(structs, VOID);
  return struct("ssd1306_op", { err: ERROR, result, step: U8, value: U8, on: BOOL });
}

export function st7789Op(structs: StructRegistry): StructType {
  return struct("st7789_op", {
    data: pointer("const uint8_t *$"),
    len: SIZE,
    err: ERROR,
    result: resultOf(structs, VOID),
    step: U8,
    phase: U8,
    settle_ms: U8,
  });
}

export function bme280Reading(structs: StructRegistry): StructType {
  return internStruct(structs, "record", "Bme280Reading", [
    { name: "temperatureC", type: F32 },
    { name: "pressurePa", type: F32 },
    { name: "humidityPct", type: F32 },
  ]);
}

export function bme280Op(structs: StructRegistry): StructType {
  return struct("bme280_op", {
    reading: resultOf(structs, bme280Reading(structs)),
    err: ERROR,
    result: resultOf(structs, VOID),
    step: U8,
  });
}
