import type { BoardManifest } from "#boards";

const KIB = 1024;
const MIB = 1_048_576;

type BoardMemory = Pick<BoardManifest, "sramBytes" | "flashBytes">;

export function formatBytes(bytes: number): string {
  if (bytes < KIB) {
    return `${bytes} B`;
  }
  const [size, unit] = bytes < MIB ? [bytes / KIB, "KB"] : [bytes / MIB, "MB"];
  return `${Number(size.toFixed(1))} ${unit}`;
}

export function formatMemory({ sramBytes, flashBytes }: BoardMemory): string {
  return `${formatBytes(sramBytes)} SRAM · ${formatBytes(flashBytes)} flash`;
}
