import type { BoardId, BoardSpec, PinDefinition } from "@0xp/panio/hal";

import { ARDUINO_MICRO, ARDUINO_NANO, ARDUINO_UNO_V2 } from "./avr.ts";
import { ESP32_C3, ESP32_C5, ESP32_C6, ESP32_S3 } from "./esp32.ts";
import { PICO, PICO_2, PICO_2_W, PICO_W } from "./rp2.ts";
import type { BoardFilter, BoardManifest } from "./types.ts";

export const BOARDS: Readonly<Record<BoardId, BoardManifest>> = {
  pico: PICO,
  "esp32-c3": ESP32_C3,
  "arduino-nano": ARDUINO_NANO,
  picow: PICO_W,
  pico2: PICO_2,
  pico2w: PICO_2_W,
  "esp32-s3": ESP32_S3,
  "esp32-c6": ESP32_C6,
  "esp32-c5": ESP32_C5,
  "arduino-micro": ARDUINO_MICRO,
  "arduino-uno-v2": ARDUINO_UNO_V2,
};

export const BOARD_IDS: readonly BoardId[] = Object.keys(BOARDS).filter(isBoardId);

export function isBoardId(value: string): value is BoardId {
  return Object.hasOwn(BOARDS, value);
}

export function getBoard(id: BoardId): BoardManifest {
  return BOARDS[id];
}

export function isDualCore(board: BoardSpec): board is BoardSpec & { readonly cores: 2 } {
  return board.cores === 2;
}

export function listBoards(filter: BoardFilter = {}): readonly BoardManifest[] {
  return Object.values(BOARDS).filter((board) => {
    const { phase = board.phase, hal = board.hal, dualCore = isDualCore(board) } = filter;
    return board.phase === phase && board.hal === hal && isDualCore(board) === dualCore;
  });
}

export function getPinById(board: BoardManifest, id: number): PinDefinition | undefined {
  return board.pins.find((pin) => pin.id === id);
}

export function getPinByName(board: BoardManifest, name: string): PinDefinition | undefined {
  const pin = board.pins.find((candidate) => candidate.name === name);
  if (pin) {
    return pin;
  }
  const aliasId = Object.hasOwn(board.pinAliases, name) ? board.pinAliases[name] : undefined;
  return aliasId === undefined ? undefined : getPinById(board, aliasId);
}
