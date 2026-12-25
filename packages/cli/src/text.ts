import path from "node:path";

import type { Lines } from "./types.ts";

const KIB = 1024;
const MIB = 1_048_576;

export function formatTable(rows: readonly Lines[]): Lines {
  const [header = []] = rows;
  const widths = header.map((_, column) =>
    Math.max(...rows.map((cells) => cells[column]?.length ?? 0)),
  );
  return rows.map((cells) =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
}

function round(value: number): string {
  return String(Number(value.toFixed(1)));
}

export function formatBytes(bytes: number): string {
  if (bytes < KIB) {
    return `${bytes} B`;
  }
  return bytes < MIB ? `${round(bytes / KIB)} KB` : `${round(bytes / MIB)} MB`;
}

export function formatPercent(percent: number): string {
  return `${percent.toFixed(1)}%`;
}

export function displayPath(cwd: string, file: string): string {
  return path.relative(cwd, file) || ".";
}
