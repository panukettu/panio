import {
  BOOL,
  ERROR,
  F32,
  I16,
  U16,
  U32,
  U8,
  VOID,
  internStruct,
  pointerTo,
  resultOf,
} from "../ctypes.ts";
import type { CType, PointerType, StructRegistry, StructType } from "../types.ts";
import { bytes, fieldsOf, struct } from "./structs.ts";

export const PULSES = pointerTo(U16);
const CONST_PULSES: PointerType = { kind: "pointer", declaration: "const uint16_t *$" };
const SAMPLES = pointerTo(I16);
const CONST_SAMPLES: PointerType = { kind: "pointer", declaration: "const int16_t *$" };

/* ---- Pulses ---- */

export const PULSE_PIN = struct("pulse_pin", {
  tick_hz: U32,
  carrier_hz: U32,
  pin: U8,
  idle_level: BOOL,
});

export const DSHOT = struct("dshot", { rate_hz: U32, pin: U8 });

/** All that a line with a fixed protocol needs. */
export const PULSE_LINE = struct("pulse_line", { pin: U8 });

export const OOK = struct("ook", { short_us: U16, long_us: U16, sync_low_us: U16, pin: U8 });

const PULSE_CALL = struct("pulse_call", { err: ERROR, count: U16, started: BOOL });

function pulseOperation(
  structs: StructRegistry,
  name: string,
  value: CType,
  fields: Readonly<Record<string, CType>>,
): StructType {
  return struct(name, { result: resultOf(structs, value), call: PULSE_CALL, ...fields });
}

export function pulseTxOp(structs: StructRegistry): StructType {
  return pulseOperation(structs, "pulse_tx_op", VOID, { tx: CONST_PULSES, tx_len: U16 });
}

/** Without `tx`, the line only listens. */
export function pulseRxOp(structs: StructRegistry): StructType {
  return pulseOperation(structs, "pulse_rx_op", U16, {
    tx: CONST_PULSES,
    data: PULSES,
    timeout_ms: U32,
    tx_len: U16,
    cap: U16,
    len: U16,
    idle_ticks: U16,
    idle_level: BOOL,
  });
}

export function dshotOp(structs: StructRegistry): StructType {
  const fields = { words: bytes(32, U16), throttle: U16, telemetry: BOOL };
  return pulseOperation(structs, "dshot_op", VOID, fields);
}

export function dshotReplyOp(structs: StructRegistry): StructType {
  const fields = { words: bytes(32, U16), reply: bytes(24, U16), throttle: U16 };
  return pulseOperation(structs, "dshot_reply_op", U32, fields);
}

export function irSendOp(structs: StructRegistry): StructType {
  const fields = { words: bytes(67, U16), address: U16, command: U8, extended: BOOL };
  return pulseOperation(structs, "ir_send_op", VOID, fields);
}

export function irReceiveOp(structs: StructRegistry): StructType {
  const fields = fieldsOf({ address: U16, command: U8, extended: BOOL, repeat: BOOL });
  const frame = internStruct(structs, "record", "NecFrame", fields);
  const state = { words: bytes(68, U16), timeout_ms: U32 };
  return pulseOperation(structs, "ir_receive_op", frame, state);
}

/** The pulse that wakes the sensor up comes before the 87 of its answer. */
export function dht11Op(structs: StructRegistry): StructType {
  const fields = fieldsOf({ humidity: F32, tempC: F32 });
  const reading = internStruct(structs, "record", "DhtReading", fields);
  return pulseOperation(structs, "dht11_op", reading, { words: bytes(88, U16) });
}

export function ds18b20Op(structs: StructRegistry): StructType {
  const fields = { words: bytes(32, U16), scratchpad: bytes(9), step: U8 };
  return pulseOperation(structs, "ds18b20_op", F32, fields);
}

export function ookSendOp(structs: StructRegistry): StructType {
  const fields = { words: bytes(66, U16), code: U32, bits: U8 };
  return pulseOperation(structs, "ook_send_op", VOID, fields);
}

export function ookReceiveOp(structs: StructRegistry): StructType {
  const fields = { words: bytes(68, U16), timeout_ms: U32, bits: U8 };
  return pulseOperation(structs, "ook_receive_op", U32, fields);
}

/* ---- Audio ---- */

/** The enum of modes is as large as that of errors. */
const AUDIO_CONFIG: StructType = {
  ...struct("audio_cfg", {
    mode: ERROR,
    sample_rate_hz: U32,
    channels: U8,
    clk_pin: U8,
    ws_pin: U8,
    data_pin: U8,
  }),
  isExternal: true,
};

export const AUDIO = struct("audio", { cfg: AUDIO_CONFIG, slot: U8, is_open: BOOL });

/** `data` is what the slot fills, and `tx` what it plays. */
export function audioOp(structs: StructRegistry): StructType {
  return struct("audio_op", {
    result: resultOf(structs, VOID),
    tx: CONST_SAMPLES,
    data: SAMPLES,
    len: U16,
    err: ERROR,
    started: BOOL,
  });
}
