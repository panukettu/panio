import {
  BOOL,
  ERROR,
  I32,
  SD_ERROR,
  SIZE,
  STRING,
  U16,
  U32,
  U8,
  VOID,
  internStruct,
  resultOf,
} from "../ctypes.ts";
import type { CType, ScalarType, StructRegistry, StructType } from "../types.ts";
import { BYTES, CHARS, DATA, bytes, fieldsOf, struct } from "./structs.ts";

/* ---- Motors ---- */

export const STEPPER = struct("stepper", {
  slot: U8,
  step: U8,
  dir: U8,
  enable: U8,
  invert_dir: BOOL,
  invert_enable: BOOL,
});

export function stepperOp(structs: StructRegistry): StructType {
  return struct("stepper_op", {
    result: resultOf(structs, VOID),
    steps: I32,
    max_speed: U32,
    acceleration: U32,
    err: ERROR,
    started: BOOL,
  });
}

/* ---- Cameras ---- */

const CAMERA_PINS = {
  xclk: U8,
  siod: U8,
  sioc: U8,
  vsync: U8,
  href: U8,
  pclk: U8,
  pwdn: U8,
  reset: U8,
  data: bytes(8),
};

/** All that a camera needs is its settings; the enum of formats is as large as that of errors. */
export const CAMERA: StructType = {
  ...struct("cam_cfg", {
    ...CAMERA_PINS,
    width: U16,
    height: U16,
    format: ERROR,
    jpeg_quality: U8,
    xclk_hz: U32,
    use_psram: BOOL,
  }),
  isExternal: true,
};

function cameraFrame(structs: StructRegistry): StructType {
  const fields = fieldsOf({ length: U32, width: U16, height: U16 });
  return internStruct(structs, "record", "CameraFrame", fields);
}

export function cameraOp(structs: StructRegistry): StructType {
  return struct("camera_op", {
    result: resultOf(structs, cameraFrame(structs)),
    data: DATA,
    cap: SIZE,
    len: SIZE,
    err: ERROR,
    started: BOOL,
  });
}

/* ---- Pictures ---- */

export function jpegSize(structs: StructRegistry): StructType {
  const fields = fieldsOf({ width: U16, height: U16 });
  return internStruct(structs, "record", "JpegSize", fields);
}

/* ---- Cards ---- */

const SD_CONFIG: StructType = {
  ...struct("sd_cfg", {
    sdmmc: BOOL,
    bus: U8,
    sck: U8,
    mosi: U8,
    miso: U8,
    cs: U8,
    cmd: U8,
    clk: U8,
    d0: U8,
    freq_hz: U32,
  }),
  isExternal: true,
};

/** `text` is what `readText` fills; `busy` lasts until a task has picked up its result. */
export const SD_CARD = struct("sd", { cfg: SD_CONFIG, text: CHARS, busy: BOOL });

/** A path of 248 bytes, which is the longest that every card driver takes, and more to tell. */
export const SD_PATH_BYTES = 250;

/** What `write` and `append` format at most without a heap, including the NUL. */
export const SD_TEXT_BYTES = 257;

const SD_CALL = struct("sd_call", { path: STRING, err: SD_ERROR, started: BOOL });

function sdOperation(
  structs: StructRegistry,
  name: string,
  value: CType,
  fields: Readonly<Record<string, CType>> = {},
): StructType {
  return struct(name, { result: resultOf(structs, value), call: SD_CALL, ...fields });
}

export function sdOp(structs: StructRegistry): StructType {
  return sdOperation(structs, "sd_op", VOID);
}

export function sdStatOp(structs: StructRegistry): StructType {
  const fields = fieldsOf({ size: U32, isDir: BOOL });
  const stat = internStruct(structs, "record", "SdStat", fields);
  return sdOperation(structs, "sd_stat_op", stat);
}

export function sdReadOp(structs: StructRegistry): StructType {
  const fields = { data: DATA, cap: SIZE, len: SIZE, offset: U32 };
  return sdOperation(structs, "sd_read_op", U32, fields);
}

/** `text` is the type of all strings that the program gets. */
export function sdTextOp(structs: StructRegistry, text: ScalarType): StructType {
  return sdOperation(structs, "sd_text_op", text, { len: SIZE, cap: U16 });
}

export function sdWriteOp(structs: StructRegistry): StructType {
  const fields = { data: BYTES, len: SIZE, append: BOOL };
  return sdOperation(structs, "sd_write_op", VOID, fields);
}
