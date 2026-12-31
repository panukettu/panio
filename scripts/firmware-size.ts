#!/usr/bin/env bun
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  BOARD_IDS,
  type BoardId,
  type Diagnostic,
  type PanioEvent,
  doctor,
  isBoardId,
  size,
} from "@0xp/panio";

export const DEFAULT_BOARDS: readonly BoardId[] = ["arduino-nano", "pico2", "esp32-c6"];
export const SIZE_SECTION_START = "<!-- panio-firmware-size:start -->";
export const SIZE_SECTION_END = "<!-- panio-firmware-size:end -->";

const FIXTURE_IDS = ["blinker", "blinker-log"] as const;
type FixtureId = (typeof FIXTURE_IDS)[number];

const BUCKET_NAMES = [
  "Your code",
  "Led",
  "Panio runtime + HAL",
  "C library",
  "Vendor SDK",
  "Unattributed",
] as const;
type BucketName = (typeof BUCKET_NAMES)[number];

interface BucketSize {
  readonly sramBytes: number;
  readonly flashBytes: number;
}

interface GroupSize extends BucketSize {
  readonly name: string;
}

type FirmwareBuckets = Readonly<Record<BucketName, BucketSize>>;

interface FirmwareSizeEntry {
  readonly board: BoardId;
  readonly fixture: FixtureId;
  readonly sramBytes: number;
  readonly sramLimit: number;
  readonly flashBytes: number;
  readonly flashLimit: number;
  readonly buckets: FirmwareBuckets;
}

export interface FirmwareSizeReport {
  readonly version: 1;
  readonly tag: string;
  readonly commit: string;
  readonly entries: readonly FirmwareSizeEntry[];
}

interface MeasureCommand {
  readonly kind: "measure";
  readonly tag: string;
  readonly commit: string;
  readonly out: string;
  readonly baseline?: string;
  readonly markdown?: string;
  readonly boards: readonly BoardId[];
}

interface UpdateBodyCommand {
  readonly kind: "update-body";
  readonly body: string;
  readonly section: string;
  readonly out: string;
}

type CliCommand = MeasureCommand | UpdateBodyCommand;

const REPO_ROOT = path.join(import.meta.dir, "..");
const INT_FORMAT = new Intl.NumberFormat("en-US");

const GROUP_TO_BUCKET: Readonly<Record<string, BucketName>> = {
  "Your code": "Your code",
  Led: "Led",
  "panio runtime and HAL": "Panio runtime + HAL",
  "C library": "C library",
  "Pico SDK": "Vendor SDK",
  "ESP-IDF": "Vendor SDK",
};

const USAGE = [
  "usage:",
  "  bun scripts/firmware-size.ts measure --tag <tag> --commit <sha> --out <json> [--baseline <json>] [--markdown <md>] [--boards <csv>]",
  "  bun scripts/firmware-size.ts update-body --body <path> --section <path> --out <path>",
].join("\n");

const MEASURE_OPTIONS = {
  tag: { type: "string" },
  commit: { type: "string" },
  out: { type: "string" },
  baseline: { type: "string" },
  markdown: { type: "string" },
  boards: { type: "string" },
} as const;

const UPDATE_BODY_OPTIONS = {
  body: { type: "string" },
  section: { type: "string" },
  out: { type: "string" },
} as const;

const FIXTURES: Readonly<Record<FixtureId, string>> = {
  blinker: [
    `import { board } from "@0xp/panio/board";`,
    `import { Program, ms } from "@0xp/panio/std/core";`,
    `import { Led } from "@0xp/panio/std/led";`,
    ``,
    `const program = new Program(board, {`,
    `  state: { ledOn: false },`,
    `  devices: { led: new Led(board.pins.LED) },`,
    `});`,
    ``,
    `program.every(ms(500), () => {`,
    `  program.state.ledOn = !program.state.ledOn;`,
    `});`,
    ``,
    `program.watch("ledOn", (ledOn) => {`,
    `  if (ledOn) {`,
    `    program.devices.led.on();`,
    `  } else {`,
    `    program.devices.led.off();`,
    `  }`,
    `});`,
    ``,
  ].join("\n"),
  "blinker-log": [
    `import { board } from "@0xp/panio/board";`,
    `import { Program, log, ms } from "@0xp/panio/std/core";`,
    `import { Led } from "@0xp/panio/std/led";`,
    ``,
    `const program = new Program(board, {`,
    `  state: { ledOn: false },`,
    `  devices: { led: new Led(board.pins.LED) },`,
    `});`,
    ``,
    `log("Hello");`,
    ``,
    `program.every(ms(500), () => {`,
    `  program.state.ledOn = !program.state.ledOn;`,
    `});`,
    ``,
    `program.watch("ledOn", (ledOn) => {`,
    `  if (ledOn) {`,
    `    program.devices.led.on();`,
    `    log("led on");`,
    `  } else {`,
    `    program.devices.led.off();`,
    `    log("led off");`,
    `  }`,
    `});`,
    ``,
  ].join("\n"),
};

export function normalizeBuckets(groups: readonly GroupSize[]): FirmwareBuckets {
  const totals: Record<BucketName, { sramBytes: number; flashBytes: number }> = {
    "Your code": { sramBytes: 0, flashBytes: 0 },
    Led: { sramBytes: 0, flashBytes: 0 },
    "Panio runtime + HAL": { sramBytes: 0, flashBytes: 0 },
    "C library": { sramBytes: 0, flashBytes: 0 },
    "Vendor SDK": { sramBytes: 0, flashBytes: 0 },
    Unattributed: { sramBytes: 0, flashBytes: 0 },
  };
  for (const group of groups) {
    const bucket = totals[GROUP_TO_BUCKET[group.name] ?? "Unattributed"];
    bucket.sramBytes += group.sramBytes;
    bucket.flashBytes += group.flashBytes;
  }
  return totals;
}

function formatBytes(bytes: number): string {
  return `${INT_FORMAT.format(bytes)} B`;
}

function formatPercent(bytes: number, limit: number): string {
  const ratio = limit > 0 ? (bytes / limit) * 100 : 0;
  return `${ratio.toFixed(1)}%`;
}

function formatSignedDelta(diff: number): string {
  if (diff === 0) {
    return "0 B";
  }
  const sign = diff > 0 ? "+" : "-";
  return `${sign}${INT_FORMAT.format(Math.abs(diff))} B`;
}

function entryKey(board: BoardId, fixture: FixtureId): string {
  return `${board}\0${fixture}`;
}

function formatBucketMetric(bytes: number, previous: number | undefined, label: string): string {
  const diff = previous === undefined ? 0 : bytes - previous;
  const delta = diff === 0 ? "" : ` (${formatSignedDelta(diff)})`;
  return label.length > 0
    ? `${formatBytes(bytes)}${delta} ${label}`
    : `${formatBytes(bytes)}${delta}`;
}

function formatBucketCell(
  current: BucketSize,
  previous: BucketSize | undefined,
  labeled: boolean,
): string {
  const sram = formatBucketMetric(current.sramBytes, previous?.sramBytes, labeled ? "SRAM" : "");
  const flash = formatBucketMetric(
    current.flashBytes,
    previous?.flashBytes,
    labeled ? "Flash" : "",
  );
  return `${sram} / ${flash}`;
}

function formatTotalMetric(bytes: number, limit: number, previous: number | undefined): string {
  const pct = formatPercent(bytes, limit);
  if (previous === undefined) {
    return `**${formatBytes(bytes)}** (${pct})`;
  }
  return `**${formatBytes(bytes)}** (${pct}, ${formatSignedDelta(bytes - previous)})`;
}

function formatTotalCell(
  entry: FirmwareSizeEntry,
  previous: FirmwareSizeEntry | undefined,
): string {
  const sram = formatTotalMetric(entry.sramBytes, entry.sramLimit, previous?.sramBytes);
  const flash = formatTotalMetric(entry.flashBytes, entry.flashLimit, previous?.flashBytes);
  return `${sram} / ${flash}`;
}

function hasNonZeroBucket(bucket: BucketSize | undefined): boolean {
  return bucket !== undefined && (bucket.sramBytes > 0 || bucket.flashBytes > 0);
}

function visibleBuckets(
  entries: readonly FirmwareSizeEntry[],
  previousByKey: ReadonlyMap<string, FirmwareSizeEntry>,
): readonly BucketName[] {
  const hasUnattributed = entries.some((entry) => {
    const prev = previousByKey.get(entryKey(entry.board, entry.fixture));
    return (
      hasNonZeroBucket(entry.buckets.Unattributed) || hasNonZeroBucket(prev?.buckets.Unattributed)
    );
  });
  return hasUnattributed ? BUCKET_NAMES : BUCKET_NAMES.filter((name) => name !== "Unattributed");
}

function renderFixtureTable(
  fixture: FixtureId,
  entries: readonly FirmwareSizeEntry[],
  previousByKey: ReadonlyMap<string, FirmwareSizeEntry>,
): string {
  const header = `| Bucket | ${entries.map((entry) => `\`${entry.board}\``).join(" | ")} |`;
  const divider = `| --- | ${entries.map(() => "---:").join(" | ")} |`;
  const bucketRows = visibleBuckets(entries, previousByKey).map((bucket, index) => {
    const cells = entries.map((entry) => {
      const prev = previousByKey.get(entryKey(entry.board, entry.fixture));
      return formatBucketCell(entry.buckets[bucket], prev?.buckets[bucket], index === 0);
    });
    return `| ${bucket} | ${cells.join(" | ")} |`;
  });
  const totalCells = entries.map((entry) =>
    formatTotalCell(entry, previousByKey.get(entryKey(entry.board, entry.fixture))),
  );
  return [
    `#### ${fixture}`,
    "",
    header,
    divider,
    ...bucketRows,
    `| **Total** | ${totalCells.join(" | ")} |`,
  ].join("\n");
}

export function renderMarkdown(report: FirmwareSizeReport, baseline?: FirmwareSizeReport): string {
  const previousByKey = new Map(
    (baseline?.entries ?? []).map((entry) => [entryKey(entry.board, entry.fixture), entry]),
  );
  const heading =
    baseline === undefined
      ? "### Firmware size (baseline)"
      : `### Firmware size (vs \`${baseline.tag}\`)`;
  const tables = FIXTURE_IDS.flatMap((fixture) => {
    const entries = report.entries.filter((entry) => entry.fixture === fixture);
    return entries.length === 0 ? [] : [renderFixtureTable(fixture, entries, previousByKey)];
  });
  return `${[heading, ...tables].join("\n\n")}\n`;
}

export function upsertSizeSection(body: string, section: string): string {
  const normalized = body.replaceAll("\r\n", "\n");
  const block = `${SIZE_SECTION_START}\n${section.trim()}\n${SIZE_SECTION_END}`;
  const startIndex = normalized.lastIndexOf(SIZE_SECTION_START);
  const endIndex = startIndex === -1 ? -1 : normalized.indexOf(SIZE_SECTION_END, startIndex);
  if (startIndex !== -1 && endIndex !== -1) {
    const before = normalized.slice(0, startIndex);
    const after = normalized.slice(endIndex + SIZE_SECTION_END.length);
    const updated = `${before}${block}${after}`;
    return updated.endsWith("\n") ? updated : `${updated}\n`;
  }
  const trimmed = normalized.trimEnd();
  return trimmed.length === 0 ? `${block}\n` : `${trimmed}\n\n${block}\n`;
}

function requireValue(value: string | undefined, name: string): string {
  if (value === undefined || value.length === 0) {
    throw new Error(`missing required flag --${name}\n${USAGE}`);
  }
  return value;
}

function parseBoards(raw: string | undefined): readonly BoardId[] {
  if (raw === undefined) {
    return DEFAULT_BOARDS;
  }
  const names = raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) {
    throw new Error(`--boards must list at least one board\n${USAGE}`);
  }
  const boards: BoardId[] = [];
  for (const name of names) {
    if (!isBoardId(name)) {
      throw new Error(
        `unknown board ${JSON.stringify(name)}; expected one of ${BOARD_IDS.join(", ")}`,
      );
    }
    boards.push(name);
  }
  return [...new Set(boards)];
}

function parseMeasureArgs(args: readonly string[]): MeasureCommand {
  const { values } = parseArgs({
    args: [...args],
    options: MEASURE_OPTIONS,
    strict: true,
    allowPositionals: false,
  });
  return {
    kind: "measure",
    tag: requireValue(values.tag, "tag"),
    commit: requireValue(values.commit, "commit"),
    out: requireValue(values.out, "out"),
    boards: parseBoards(values.boards),
    ...(values.baseline !== undefined && { baseline: values.baseline }),
    ...(values.markdown !== undefined && { markdown: values.markdown }),
  };
}

function parseUpdateBodyArgs(args: readonly string[]): UpdateBodyCommand {
  const { values } = parseArgs({
    args: [...args],
    options: UPDATE_BODY_OPTIONS,
    strict: true,
    allowPositionals: false,
  });
  return {
    kind: "update-body",
    body: requireValue(values.body, "body"),
    section: requireValue(values.section, "section"),
    out: requireValue(values.out, "out"),
  };
}

function parseCommand(argv: readonly string[]): CliCommand {
  const [subcommand, ...rest] = argv;
  if (subcommand === "measure") {
    return parseMeasureArgs(rest);
  }
  if (subcommand === "update-body") {
    return parseUpdateBodyArgs(rest);
  }
  throw new Error(`unknown command ${JSON.stringify(subcommand ?? "")}\n${USAGE}`);
}

async function readBaseline(filePath: string | undefined): Promise<FirmwareSizeReport | undefined> {
  if (filePath === undefined) {
    return undefined;
  }
  const parsed: Partial<FirmwareSizeReport> | null = JSON.parse(await Bun.file(filePath).text());
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof parsed.tag !== "string" ||
    !Array.isArray(parsed.entries)
  ) {
    throw new Error(`invalid baseline report in ${filePath}: expected { tag, entries[] }`);
  }
  return parsed as FirmwareSizeReport;
}

function logToolchainEvent(event: PanioEvent): void {
  if (event.type !== "build_event") {
    return;
  }
  const inner = event.event;
  if (inner.type === "install_start") {
    process.stderr.write(`installing ${inner.id} from ${inner.url}\n`);
  } else if (inner.type === "install_complete") {
    process.stderr.write(`installed ${inner.id}\n`);
  }
}

async function ensureToolchains(projectRoot: string, boards: readonly BoardId[]): Promise<void> {
  const report = await doctor({ projectRoot, boards, install: true }, logToolchainEvent);
  const unready = report.boards.filter((item) => !item.ready);
  if (unready.length > 0) {
    const detail = unready
      .map((item) => `${item.board} (missing: ${item.missing.join(", ")})`)
      .join("; ");
    throw new Error(`toolchains not ready after install: ${detail}`);
  }
}

async function prepareFixtureProject(
  rootDir: string,
  board: BoardId,
  fixture: FixtureId,
): Promise<string> {
  const projectRoot = path.join(rootDir, `${board}-${fixture}`);
  const scopeDir = path.join(projectRoot, "node_modules", "@0xp");
  await mkdir(scopeDir, { recursive: true });
  await symlink(REPO_ROOT, path.join(scopeDir, "panio"));
  await Bun.write(
    path.join(projectRoot, "panio.config.json"),
    `${JSON.stringify({ board }, null, 2)}\n`,
  );
  await Bun.write(
    path.join(projectRoot, "tsconfig.json"),
    `${JSON.stringify({ extends: "@0xp/panio/tsconfig.base.json" }, null, 2)}\n`,
  );
  await Bun.write(path.join(projectRoot, "src", "main.ts"), FIXTURES[fixture]);
  return projectRoot;
}

function formatDiagnostics(diagnostics: readonly Diagnostic[]): string {
  return diagnostics
    .map(
      (diag) =>
        `${diag.file}:${diag.line}:${diag.col} [${diag.severity}] ${diag.code}: ${diag.message}`,
    )
    .join("\n");
}

async function measureFixture(
  rootDir: string,
  board: BoardId,
  fixture: FixtureId,
): Promise<FirmwareSizeEntry> {
  const projectRoot = await prepareFixtureProject(rootDir, board, fixture);
  const diagnostics: Diagnostic[] = [];
  const result = await size({ projectRoot, board }, (event) => {
    if (event.type === "diagnostics") {
      diagnostics.push(...event.diagnostics);
    }
  });
  if (!result.ok) {
    const details = formatDiagnostics(diagnostics);
    const suffix = details.length > 0 ? `\n${details}` : "";
    throw new Error(`${board}/${fixture} failed (${result.code}): ${result.message}${suffix}`);
  }
  const { sramBytes, sramLimit, flashBytes, flashLimit, groups } = result.report;
  return {
    board,
    fixture,
    sramBytes,
    sramLimit,
    flashBytes,
    flashLimit,
    buckets: normalizeBuckets(groups),
  };
}

async function measureAll(boards: readonly BoardId[]): Promise<FirmwareSizeEntry[]> {
  const rootDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-fw-size-")));
  try {
    await ensureToolchains(rootDir, boards);
    const entries: FirmwareSizeEntry[] = [];
    for (const board of boards) {
      for (const fixture of FIXTURE_IDS) {
        entries.push(await measureFixture(rootDir, board, fixture));
      }
    }
    return entries;
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

async function runMeasure(cmd: MeasureCommand): Promise<void> {
  const baseline = await readBaseline(cmd.baseline);
  const entries = await measureAll(cmd.boards);
  const report: FirmwareSizeReport = {
    version: 1,
    tag: cmd.tag,
    commit: cmd.commit,
    entries,
  };
  await Bun.write(cmd.out, `${JSON.stringify(report, null, 2)}\n`);
  if (cmd.markdown !== undefined) {
    await Bun.write(cmd.markdown, renderMarkdown(report, baseline));
  }
}

async function runUpdateBody(cmd: UpdateBodyCommand): Promise<void> {
  const body = await Bun.file(cmd.body).text();
  const section = await Bun.file(cmd.section).text();
  await Bun.write(cmd.out, upsertSizeSection(body, section));
}

async function main(argv: readonly string[]): Promise<void> {
  const command = parseCommand(argv);
  if (command.kind === "measure") {
    await runMeasure(command);
  } else {
    await runUpdateBody(command);
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
