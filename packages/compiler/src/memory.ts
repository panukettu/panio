import type { BoardManifest } from "#boards";

import { abiOf, layoutOf } from "./ctypes.ts";
import type {
  Features,
  MemoryBreakdownItem,
  MemoryCategory,
  MemoryReport,
  StaticObject,
} from "./types.ts";

/** `sizeof(panio_rt_t)` with the table sizes from `emit/limits.ts`. */
const RT_BYTES = { avr: 313, rp2: 916, esp32: 916 };

function rtItems({ hal, cores }: BoardManifest): readonly MemoryBreakdownItem[] {
  return Array.from({ length: cores }, (_, core) => ({
    name: `executor of core ${core}`,
    category: "rt",
    bytes: RT_BYTES[hal],
  }));
}

function halItems(
  { halOverheadBytes, wifiOverheadBytes = 0, bleOverheadBytes = 0 }: BoardManifest,
  { wifi, ble }: Features,
): readonly MemoryBreakdownItem[] {
  return [
    { name: "HAL", category: "hal", bytes: halOverheadBytes },
    ...(wifi ? [{ name: "Wi-Fi stack", category: "hal", bytes: wifiOverheadBytes } as const] : []),
    ...(ble ? [{ name: "BLE stack", category: "hal", bytes: bleOverheadBytes } as const] : []),
  ];
}

function sumOf(items: readonly MemoryBreakdownItem[], category?: MemoryCategory): number {
  let total = 0;
  for (const item of items) {
    total += category === undefined || item.category === category ? item.bytes : 0;
  }
  return total;
}

/** Static SRAM of the firmware. The stack uses what is left. */
export function reportMemory(
  board: BoardManifest,
  statics: readonly StaticObject[],
  features: Features,
): MemoryReport {
  const abi = abiOf(board.hal);
  const items: readonly MemoryBreakdownItem[] = [
    ...halItems(board, features),
    ...rtItems(board),
    ...statics.map(({ label, category, type }) => ({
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
    totalSramBytes,
    sramLimitBytes: board.sramBytes,
    sramPct: (totalSramBytes / board.sramBytes) * 100,
    fits: totalSramBytes <= board.sramBytes,
    items,
  };
}
