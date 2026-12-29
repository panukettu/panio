import path from "node:path";

import {
  type BoardId,
  type BuildResult,
  type Diagnostic,
  type HttpReport,
  type MemoryReport,
  type SerialDataEvent,
  type SizeReport,
  describeBoard,
} from "@0xp/panio";

import { formatDoctorReport } from "./doctor-report.ts";
import { deviceName } from "./ports.ts";
import { displayPath, formatBytes, formatPercent, formatTable } from "./text.ts";
import type {
  BuildEventMap,
  CliError,
  EventFormatters,
  EventOf,
  EventView,
  Lines,
  ReportEvent,
  ReportEventMap,
} from "./types.ts";

const PROGRESS_STEP_PERCENT = 25;

/** `file:line:col` from the working directory, which is what editors resolve it against. */
function formatDiagnostic(
  { cwd, projectRoot }: EventView,
  { file, line, col, severity, code, message }: Diagnostic,
): string {
  const text = `${severity} [${code}]: ${message}`;
  /* TypeScript reports problems with the project as a whole without a file. */
  return file === ""
    ? text
    : `${displayPath(cwd, path.join(projectRoot, file))}:${line}:${col}: ${text}`;
}

function formatArrays({ arrays }: MemoryReport): Lines {
  const rows = arrays.map(({ name, element, length, storage, bytes }): Lines =>
    storage === "heap"
      ? [name, `${element}[]`, storage, "-"]
      : [name, `${element}[${length}]`, storage, `${bytes} B`],
  );
  return rows.length === 0 ? [] : formatTable([["ARRAY", "TYPE", "STORAGE", "SIZE"], ...rows]);
}

function formatMemory(report: MemoryReport): Lines {
  const { totalSramBytes, sramLimitBytes, sramPct } = report;
  const estimate = `${totalSramBytes} of ${sramLimitBytes} B (${formatPercent(sramPct)})`;
  return [`SRAM estimate: ${estimate}`, ...formatArrays(report)];
}

function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function formatHttp(report: HttpReport): Lines {
  const { routes, assets, assetBytes, maxConnections, rxBufferSize, txBufferSize } = report;
  const files = `${countLabel(assets, "asset")} (${formatBytes(assetBytes)})`;
  const limit = `max ${countLabel(maxConnections, "connection")}`;
  const buffers = `RX ${rxBufferSize} B, TX ${txBufferSize} B`;
  return [`HTTP: ${countLabel(routes, "route")}, ${files}, ${limit}, ${buffers}`];
}

function usageRow(name: string, used: number, limit: number): Lines {
  return [name, `${used} B`, `${limit} B`, formatPercent((used / limit) * 100)];
}

function formatUsage(id: BoardId, { flashBytes, flashLimitBytes, sramBytes }: BuildResult): Lines {
  const board = describeBoard(id);
  return formatTable([
    ["MEMORY", "USED", "LIMIT", "USAGE"],
    usageRow("Flash", flashBytes, flashLimitBytes ?? board.flashBytes),
    usageRow("SRAM", sramBytes, board.sramBytes),
  ]);
}

function formatSize(
  { groups, items, flashBytes, sramBytes, flashLimit, sramLimit }: SizeReport,
  { cwd, projectRoot }: EventView,
): Lines {
  const rows = groups.map((group) => [
    group.name,
    `${group.flashBytes} B`,
    formatPercent(group.flashPct),
    `${group.sramBytes} B`,
    formatPercent(group.sramPct),
  ]);
  const entries = items.map((item) => {
    const { source } = item;
    const location = source
      ? `${displayPath(cwd, path.join(projectRoot, source.file))}:${source.line}:${source.col}`
      : "";
    return [item.name, `${item.flashBytes} B`, `${item.sramBytes} B`, item.group, location];
  });
  return [
    ...formatTable([
      ["GROUP", "FLASH", "SHARE", "SRAM", "SHARE"],
      ...rows,
      ["Total", `${flashBytes} B`, "", `${sramBytes} B`, ""],
      [
        "Limit",
        `${flashLimit} B`,
        formatPercent((100 * flashBytes) / flashLimit),
        `${sramLimit} B`,
        formatPercent((100 * sramBytes) / sramLimit),
      ],
    ]),
    "",
    ...formatTable([["ITEM", "FLASH", "SRAM", "GROUP", "SOURCE"], ...entries]),
  ];
}

/** In UTC. */
function formatSerialData({ timestampMs, line }: SerialDataEvent): string {
  return `[${new Date(timestampMs).toISOString().slice(11, 23)}] ${line}`;
}

export function formatError({ message, candidates = [] }: CliError): Lines {
  const ports = candidates.map((candidate) => [`  ${candidate.port}`, deviceName(candidate)]);
  return [`error: ${message}`, ...formatTable(ports)];
}

const BUILD_FORMATTERS: EventFormatters<BuildEventMap> = {
  install_start: ({ id, url }) => [`downloading ${id} from ${url}`],
  download_progress: ({ id, receivedBytes, totalBytes }, { progress }) =>
    progress(`downloading ${id}`, totalBytes === null ? 0 : (receivedBytes / totalBytes) * 100),
  extract_start: ({ id }) => [`extracting ${id}`],
  install_complete: ({ id, root }) => [`installed ${id} in ${root}`],
  hal_cache_hit: () => [],
  hal_cache_miss: ({ board }) => [`building the HAL of ${board}`],
  compile_start: ({ file }) => [`compiling ${path.basename(file)}`],
  link_start: ({ output }) => [`linking ${path.basename(output)}`],
  /* `build_complete` carries the same sizes. */
  size_report: () => [],
  artifact_ready: ({ path: file, bytes }, { cwd }) => [
    `created ${displayPath(cwd, file)} (${formatBytes(bytes)})`,
  ],
};

const FORMATTERS: EventFormatters<ReportEventMap> = {
  init_file: ({ path: file, created }, { cwd }) => [
    `${created ? "created" : "kept"} ${displayPath(cwd, file)}`,
  ],
  init_install: ({ command }) => [`installing packages with ${command.join(" ")}`],
  board_dts_written: ({ path: file, board }, { cwd }) => [
    `generated ${displayPath(cwd, file)} for ${board}`,
  ],
  diagnostics: ({ diagnostics }, view) =>
    diagnostics.map((diagnostic) => formatDiagnostic(view, diagnostic)),
  memory_report: ({ report }) => formatMemory(report),
  build_event: ({ event }, view) => formatWith(BUILD_FORMATTERS, event, view),
  build_complete: ({ board, result }) => formatUsage(board, result),
  size: ({ report }, view) => formatSize(report, view),
  flash_progress: ({ event: { stage, percent } }, { progress }) => progress(stage, percent),
  flash_complete: ({ event: { bytes, port, durationMs } }) => [
    `flashed ${formatBytes(bytes)} to ${port} in ${(durationMs / 1000).toFixed(1)} s`,
  ],
  serial_state: ({ event: { connected, port } }) => [
    `${connected ? "connected to" : "disconnected from"} ${port}`,
  ],
  serial_data: ({ event }) => [formatSerialData(event)],
  doctor_report: ({ report }) => formatDoctorReport(report),
  /* The message repeats the `error` or `diagnostics` event before it. */
  dev_cycle: ({ cycle, stage }) => [`cycle ${cycle}: ${stage}`],
};

function formatWith<M, T extends keyof M>(
  formatters: EventFormatters<M>,
  event: EventOf<M, T>,
  view: EventView,
): Lines {
  return formatters[event.type](event, view);
}

export function formatEvent(event: ReportEvent, view: EventView): Lines {
  return formatWith(FORMATTERS, event, view);
}

/** One line per stage and quarter. */
export function createProgress(): EventView["progress"] {
  let last = "";
  return (stage, percent) => {
    const step = Math.floor(percent / PROGRESS_STEP_PERCENT) * PROGRESS_STEP_PERCENT;
    const line = `${stage} ${step}%`;
    if (line === last) {
      return [];
    }
    last = line;
    return [line];
  };
}
