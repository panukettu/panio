import type { LinkedFirmware, LinkOrigin, LinkPart } from "#builder";
import { type CompileOutput, type SymbolLabel, stringLiteral } from "#compiler";

import { measureProject } from "./build.ts";
import { discardEvent } from "./events.ts";
import { openProject } from "./project.ts";
import type {
  CoreSizeResult,
  EventSink,
  McuBuildOptions,
  Project,
  SizeGroup,
  SizeItem,
  SizeReport,
} from "./types.ts";

const PROJECT = "Your code";
const GROUPS: Record<Exclude<LinkOrigin, "sdk" | "app">, string> = {
  persist: "Persistent state",
  radio: "Radio",
  runtime: "panio runtime and HAL",
  wifi: "Wi-Fi",
  ble: "BLE",
  lwip: "lwIP",
  libc: "C library",
  other: "Unattributed",
};

type Totals = Pick<SizeReport, "flashBytes" | "sramBytes">;
type Labels = CompileOutput["labels"];

type Board = Project["board"];
function weight(item: Totals, board: Board) {
  return Math.max(item.flashBytes / board.flashBytes, item.sramBytes / board.sramBytes);
}

function title({ group }: SymbolLabel): string {
  if (group === "project") {
    return PROJECT;
  }
  if (group === "Wifi") {
    return GROUPS.wifi;
  }
  if (group === "Ble" || group === "BleCentral") {
    return GROUPS.ble;
  }
  if (group === "persist") {
    return GROUPS.persist;
  }
  if (group === "runtime") {
    return GROUPS.runtime;
  }
  return group === "web" ? "Web files and routes" : group;
}

type Identity = Pick<SizeItem, "group" | "source"> & { readonly name: string | undefined };
function identify(
  { origin, owner, symbol, text }: LinkPart,
  labels: Labels,
  sdk: string,
): Identity {
  if (origin !== "app") {
    return { group: origin === "sdk" ? sdk : GROUPS[origin], name: symbol };
  }
  const label = (text && labels[stringLiteral(text)]) || (owner && labels[owner]);
  if (label) {
    return { ...label, group: title(label) };
  }
  return helper(owner, symbol);
}

function helper(owner: string | undefined, symbol: string | undefined) {
  if (
    owner &&
    /^(?:memcpy|memset|memmove|strlen|strcmp|memcmp|strcpy|strncpy|strchr|abs|sqrt|fabs)$/u.test(
      owner,
    )
  ) {
    return { group: GROUPS.libc, name: owner };
  }
  if (owner && /^(?:panio_|g_rt\d|main$|app_main$)/u.test(owner)) {
    return { group: GROUPS.runtime, name: symbol };
  }
  return { group: PROJECT, name: undefined };
}

function groupSizes(board: Board, totals: Totals, groups: Map<string, Totals>): SizeGroup[] {
  return Array.from(groups, ([name, { flashBytes, sramBytes }]) => ({
    name,
    flashBytes,
    sramBytes,
    flashPct: (flashBytes / totals.flashBytes) * 100,
    sramPct: (sramBytes / totals.sramBytes) * 100,
  })).toSorted((a, b) => weight(b, board) - weight(a, board));
}

/** Keep source locations visible even when a radio SDK dominates the image. */
function topItems(items: Map<string, SizeItem>, board: Board) {
  const largest = (a: SizeItem, b: SizeItem) => weight(b, board) - weight(a, board);
  const ordered = [...items.values()].toSorted(largest);
  const local = ordered.filter((item) => item.source);
  const selected = new Set([...ordered.slice(0, 7), ...local, ...ordered.slice(7, 15)]);
  return [...selected].slice(0, 15).toSorted(largest);
}

function add(a: Totals | undefined, b: Totals): Totals {
  return {
    flashBytes: (a?.flashBytes ?? 0) + b.flashBytes,
    sramBytes: (a?.sramBytes ?? 0) + b.sramBytes,
  };
}

function summarize(linked: LinkedFirmware, labels: Labels, board: Board): SizeReport {
  const groups = new Map<string, Totals>();
  const items = new Map<string, SizeItem>();
  const sdk = board.hal === "rp2" ? "Pico SDK" : "ESP-IDF";
  for (const part of linked.parts) {
    const entry = identify(part, labels, sdk);
    groups.set(entry.group, add(groups.get(entry.group), part));
    if (entry.name) {
      const key = JSON.stringify([entry.group, entry.name, entry.source]);
      items.set(key, { ...entry, name: entry.name, ...add(items.get(key), part) });
    }
  }
  const { flashBytes, sramBytes } = linked;
  return {
    flashBytes,
    sramBytes,
    flashLimit: board.flashBytes,
    sramLimit: board.sramBytes,
    groups: groupSizes(board, linked, groups),
    items: topItems(items, board),
  };
}

export async function size(
  options: McuBuildOptions,
  onEvent: EventSink = discardEvent,
): Promise<CoreSizeResult> {
  const project = await openProject(options);
  const result = await measureProject(project, options, onEvent);
  if (!result.ok) {
    return result;
  }
  const { linked, labels } = result.value;
  const board = project.board.id;
  const report = summarize(linked, labels, { ...project.board, flashBytes: linked.flashLimit });
  onEvent({ type: "size", board, report });
  return { ok: true, board, report };
}
