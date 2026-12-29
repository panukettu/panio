import type { BoardId, BoardSpec, PinDefinition } from "@0xp/panio/hal";

import { ARDUINO_MICRO, ARDUINO_NANO, ARDUINO_UNO_V2 } from "./avr.ts";
import { ESP32, ESP32_C3, ESP32_C5, ESP32_C6, ESP32_S3 } from "./esp32.ts";
import { PICO, PICO_2, PICO_2_W, PICO_W } from "./rp2.ts";
import type { BoardFilter, BoardManifest } from "./types.ts";
import {
  BEETLE_RP2350,
  ESP32_C3_OLED,
  ESP32_C3_SUPERMINI,
  ESP32_C6_SUPERMINI,
  ESP32_S3_N16R8,
  ESP32_S3_SUPERMINI,
  FEATHER_RP2040,
  M5STICKC_PLUS2,
  MAKER_PI_PICO_MINI_W,
  PICO_LIPO,
  WS_RP2040_ROUND,
  XIAO_ESP32_S3,
} from "./variants.ts";

/** RP2 keeps two sectors below BTstack's two and the RP2350-E10 sector. ESP32 uses NVS. */
export function persistFlashBytes({ hal, mcu }: BoardManifest): number {
  if (hal === "avr") {
    return 0;
  }
  if (hal === "esp32") {
    return 8 * 4096;
  }
  return (mcu === "rp2350" ? 5 : 4) * 4096;
}

export function applicationFlashBytes(board: BoardManifest, persist = false): number {
  const offset = board.hal === "esp32" ? 0x1_00_00 : 0;
  return board.flashBytes - offset - (persist ? persistFlashBytes(board) : 0);
}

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
  "esp32-c3-supermini": ESP32_C3_SUPERMINI,
  "esp32-c3-oled": ESP32_C3_OLED,
  "esp32-c6-supermini": ESP32_C6_SUPERMINI,
  "xiao-esp32-s3": XIAO_ESP32_S3,
  "esp32-s3-n16r8": ESP32_S3_N16R8,
  "esp32-s3-supermini": ESP32_S3_SUPERMINI,
  "pico-lipo": PICO_LIPO,
  "maker-pi-pico-mini-w": MAKER_PI_PICO_MINI_W,
  "feather-rp2040": FEATHER_RP2040,
  "beetle-rp2350": BEETLE_RP2350,
  "ws-rp2040-round": WS_RP2040_ROUND,
  esp32: ESP32,
  "m5stickc-plus2": M5STICKC_PLUS2,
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
