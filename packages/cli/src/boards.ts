import { type BoardManifest, getPinById } from "@0xp/panio";

import { formatBytes, formatTable } from "./text.ts";
import type { Lines } from "./types.ts";

const HERTZ_PER_MHZ = 1_000_000;

export function formatBoardList(boards: readonly BoardManifest[]): Lines {
  const rows = boards.map((board) => [
    board.id,
    board.name,
    `${board.mcu} (${board.arch})`,
    formatBytes(board.sramBytes),
    formatBytes(board.flashBytes),
    board.hal,
    board.flashProtocol,
  ]);
  return formatTable([["BOARD", "NAME", "MCU", "SRAM", "FLASH", "HAL", "PROTOCOL"], ...rows]);
}

export function formatUsbId(vid: number, pid: number): string {
  return [vid, pid].map((id) => id.toString(16).padStart(4, "0")).join(":");
}

function formatProperties(board: BoardManifest): Lines {
  const { arch, clock, cores, flashBaud, flashProtocol, usb, wireless } = board;
  const mhz = clock.hz / HERTZ_PER_MHZ;
  const reserved = formatBytes(board.halOverheadBytes);
  return formatTable([
    ["MCU", `${board.mcu} (${arch}), ${cores} ${cores === 1 ? "core" : "cores"}, ${mhz} MHz`],
    ["SRAM", `${formatBytes(board.sramBytes)}, ${reserved} reserved by the HAL`],
    ["Flash", formatBytes(board.flashBytes)],
    ["Protocol", flashBaud === undefined ? flashProtocol : `${flashProtocol}, ${flashBaud} baud`],
    ["Toolchain", `${board.toolchain}, ${board.sdk}`],
    ["USB", usb.map(({ vid, pid }) => formatUsbId(vid, pid)).join(", ") || "none"],
    ["Wireless", wireless.join(", ") || "none"],
  ]);
}

function formatPins({ pins, pinAliases }: BoardManifest): Lines {
  const aliases = Object.entries(pinAliases);
  const rows = pins.map(({ id, name, capabilities }) => [
    name,
    aliases
      .filter(([, target]) => target === id)
      .map(([alias]) => alias)
      .join(", "),
    capabilities.join(" "),
  ]);
  return formatTable([["PIN", "ALIAS", "CAPABILITIES"], ...rows]);
}

function pinNames(board: BoardManifest, ids: readonly number[]): string {
  return ids.map((id) => getPinById(board, id)?.name ?? `#${id}`).join(" ");
}

function formatBuses(board: BoardManifest): Lines {
  const rows = Object.entries(board.buses).flatMap(([kind, buses]) =>
    buses.flatMap(({ id, pins }) =>
      Object.entries(pins).map(([signal, ids]) => [
        `${kind}${id}`,
        signal.slice(kind.length + 1),
        pinNames(board, ids),
      ]),
    ),
  );
  return formatTable([["BUS", "SIGNAL", "PINS"], ...rows]);
}

export function formatBoard(board: BoardManifest): Lines {
  return [
    `${board.name} (${board.id})`,
    "",
    ...formatProperties(board),
    "",
    ...formatPins(board),
    "",
    ...formatBuses(board),
  ];
}
