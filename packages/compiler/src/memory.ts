import type { BoardManifest } from "#boards";

import { abiOf, describeType, isString, layoutOf } from "./ctypes.ts";
import { arrayType } from "./lower/arrays.ts";
import type {
  Abi,
  ArrayInstance,
  ArrayReport,
  Features,
  GeneratedProgram,
  MemoryBreakdownItem,
  MemoryCategory,
  MemoryReport,
} from "./types.ts";

/** `sizeof(panio_rt_t)` with the table sizes from `emit/limits.ts`. */
const RT_BYTES = { avr: 313, rp2: 916, esp32: 916 };

/**
 * Room for the calls of a firmware on AVR, where the stack grows towards the static data without a
 * check. An app with an LED, a button and logs needs 184 bytes; helpers that build texts need more.
 */
const AVR_STACK_BYTES = 256;

function rtItems({ hal, cores }: BoardManifest): readonly MemoryBreakdownItem[] {
  return Array.from({ length: cores }, (_, core) => ({
    name: `executor of core ${core}`,
    category: "rt",
    bytes: RT_BYTES[hal],
  }));
}

function halItems(
  {
    halOverheadBytes,
    wifiOverheadBytes = 0,
    bleOverheadBytes = 0,
    httpOverheadBytes,
  }: BoardManifest,
  { wifi, ble, http }: Features,
): readonly MemoryBreakdownItem[] {
  return [
    { name: "HAL", category: "hal", bytes: halOverheadBytes },
    ...(wifi ? [{ name: "Wi-Fi stack", category: "hal", bytes: wifiOverheadBytes } as const] : []),
    ...(ble ? [{ name: "BLE stack", category: "hal", bytes: bleOverheadBytes } as const] : []),
    ...(http && httpOverheadBytes !== undefined
      ? [{ name: "HTTP stack", category: "hal", bytes: httpOverheadBytes } as const]
      : []),
  ];
}

function stackItems({ hal }: BoardManifest): readonly MemoryBreakdownItem[] {
  return hal === "avr" ? [{ name: "stack margin", category: "stack", bytes: AVR_STACK_BYTES }] : [];
}

function sumOf(items: readonly MemoryBreakdownItem[], category?: MemoryCategory): number {
  let total = 0;
  for (const item of items) {
    total += category === undefined || item.category === category ? item.bytes : 0;
  }
  return total;
}

function reportArray(array: ArrayInstance, abi: Abi): ArrayReport {
  const { name, element, capacity, storage } = array;
  const bytes = storage === "heap" ? 0 : layoutOf(arrayType(array), abi).size;
  return {
    name,
    element: isString(element) ? "string" : describeType(element),
    length: capacity,
    storage,
    bytes,
  };
}

/** Static SRAM of the firmware, and what is kept free for the stack. */
export function reportMemory(
  board: BoardManifest,
  { statics, arrays, features }: Pick<GeneratedProgram, "statics" | "arrays" | "features">,
): MemoryReport {
  const abi = abiOf(board.hal);
  const items: readonly MemoryBreakdownItem[] = [
    ...halItems(board, features),
    ...rtItems(board),
    ...stackItems(board),
    ...statics
      .filter(({ isInFlash }) => isInFlash !== true)
      .map(({ label, category, type }) => ({
        name: label,
        category,
        bytes: layoutOf(type, abi).size,
      })),
  ];
  const totalSramBytes = sumOf(items);
  return {
    halOverheadBytes: sumOf(items, "hal"),
    rtOverheadBytes: sumOf(items, "rt"),
    stateBytes: sumOf(items, "state"),
    devicesBytes: sumOf(items, "devices"),
    tasksBytes: sumOf(items, "tasks"),
    channelsBytes: sumOf(items, "channels"),
    arraysBytes: sumOf(items, "arrays"),
    heapBytes: sumOf(items, "heap"),
    stackBytes: sumOf(items, "stack"),
    totalSramBytes,
    sramLimitBytes: board.sramBytes,
    sramPct: (totalSramBytes / board.sramBytes) * 100,
    fits: totalSramBytes <= board.sramBytes,
    items,
    arrays: arrays.map((array) => reportArray(array, abi)),
  };
}
