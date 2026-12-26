import type { DetectedPort } from "@0xp/panio";

import { formatUsbId } from "./boards.ts";
import { formatTable } from "./text.ts";
import type { Lines } from "./types.ts";

export function deviceName({ manufacturer, product }: DetectedPort): string {
  return [manufacturer, product].filter((text) => text !== null).join(" ");
}

function portRow(detected: DetectedPort): Lines {
  const { port, kind, vid, pid, boardHints } = detected;
  return [
    port,
    kind,
    boardHints.join(", ") || "unknown",
    vid === null || pid === null ? "" : formatUsbId(vid, pid),
    deviceName(detected),
  ];
}

export function formatPorts(ports: readonly DetectedPort[]): Lines {
  return ports.length === 0
    ? ["no ports detected"]
    : formatTable([["PORT", "KIND", "BOARD", "USB ID", "DEVICE"], ...ports.map(portRow)]);
}
