import {
  BLE_ERROR,
  BOOL,
  CHAR,
  I8,
  U16,
  U32,
  U8,
  VOID,
  arrayPointer,
  headerOf,
  internStruct,
  pointerTo,
  resultOf,
} from "../ctypes.ts";
import type { CType, ScalarType, StructRegistry, StructType } from "../types.ts";
import { BYTES, DATA, bytes, fieldsOf, struct } from "./structs.ts";

export const ADDRESS_BYTES = 6;

/** What `panio_hal.h` has for a device that a scan has found. */
export const FOUND: StructType = {
  ...struct("ble_scan_result", {
    addr: bytes(ADDRESS_BYTES),
    addr_type: U8,
    rssi: I8,
    name: bytes(32, CHAR),
  }),
  isExternal: true,
};

/** The same device as the program sees it. */
export function scanResult(structs: StructRegistry, text: ScalarType): StructType {
  const fields = fieldsOf({ addr: arrayPointer(U8), addrType: U8, rssi: I8, name: text });
  return internStruct(structs, "record", "BleScanResult", fields);
}

/** Without a heap, the list of the last scan belongs to the device. */
export function bleCentral(
  structs: StructRegistry,
  text: ScalarType,
  hasHeap: boolean,
): StructType {
  const list = { list: headerOf(scanResult(structs, text)), addrs: pointerTo(headerOf(U8)) };
  return struct("ble_central", {
    found: pointerTo(FOUND),
    ...(!hasHeap && list),
    busy: BOOL,
  });
}

const CALL = struct("ble_call", { err: BLE_ERROR, started: BOOL });

export function bleScanOp(structs: StructRegistry, text: ScalarType): StructType {
  const list = arrayPointer(scanResult(structs, text));
  const fields = { call: CALL, duration_ms: U32, cap: U8, count: U8 };
  return struct("ble_scan_op", { result: resultOf(structs, list), ...fields });
}

export function bleConnectOp(structs: StructRegistry): StructType {
  const fields = { call: CALL, timeout_ms: U32, addr: bytes(ADDRESS_BYTES), addr_type: U8 };
  return struct("ble_connect_op", { result: resultOf(structs, VOID), ...fields });
}

const CHARS = { kind: "pointer", declaration: "const char *$" } as const;

function characteristicOp(
  structs: StructRegistry,
  name: string,
  value: CType,
  fields: Readonly<Record<string, CType>>,
): StructType {
  const target = { call: CALL, service_uuid: CHARS, char_uuid: CHARS };
  return struct(name, { result: resultOf(structs, value), ...target, ...fields });
}

/** Reads a characteristic, or waits for its next notification. */
export function bleGetOp(structs: StructRegistry): StructType {
  const fields = { data: DATA, timeout_ms: U32, cap: U16, len: U16 };
  return characteristicOp(structs, "ble_get_op", U16, fields);
}

export function blePutOp(structs: StructRegistry): StructType {
  const fields = { data: BYTES, len: U16, with_response: BOOL };
  return characteristicOp(structs, "ble_put_op", VOID, fields);
}
