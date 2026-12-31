import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type BoardId, doctor } from "@0xp/panio";

import {
  DEFAULT_BOARDS,
  type FirmwareSizeReport,
  SIZE_SECTION_END,
  SIZE_SECTION_START,
  normalizeBuckets,
  renderMarkdown,
  upsertSizeSection,
} from "../../scripts/firmware-size.ts";

interface E2ePaths {
  readonly outJson: string;
  readonly outMd: string;
  readonly baselineJson: string;
  readonly bodyIn: string;
  readonly bodyOut: string;
}

const REPO_ROOT = path.join(import.meta.dir, "../..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts/firmware-size.ts");

const workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-fw-size-test-")));
afterAll(async () => rm(workDir, { recursive: true, force: true }));

const doctorReport = await doctor({ projectRoot: REPO_ROOT, boards: DEFAULT_BOARDS });
const readyBoard: BoardId | undefined = doctorReport.boards.find(({ ready }) => ready)?.board;

async function runScript(args: readonly string[]): Promise<string> {
  const proc = Bun.spawn([process.execPath, SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`firmware-size.ts exited ${exitCode}:\n${stderr}\n${stdout}`);
  }
  return stdout;
}

function makeE2ePaths(): E2ePaths {
  return {
    outJson: path.join(workDir, "size.json"),
    outMd: path.join(workDir, "size.md"),
    baselineJson: path.join(workDir, "baseline.json"),
    bodyIn: path.join(workDir, "body-in.md"),
    bodyOut: path.join(workDir, "body-out.md"),
  };
}

function assertMeasuredReport(report: FirmwareSizeReport, board: BoardId): void {
  expect(report.version).toBe(1);
  expect(report.tag).toBe("v0.7.1");
  expect(report.commit).toBe("deadbeef");
  expect(report.entries).toHaveLength(2);

  const blinker = report.entries.find((entry) => entry.fixture === "blinker");
  const blinkerLog = report.entries.find((entry) => entry.fixture === "blinker-log");
  expect(blinker).toBeDefined();
  expect(blinkerLog).toBeDefined();
  expect(blinker!.board).toBe(board);
  expect(blinker!.sramBytes).toBeGreaterThan(0);
  expect(blinker!.sramBytes).toBeLessThanOrEqual(blinker!.sramLimit);
  expect(blinker!.flashBytes).toBeGreaterThan(0);
  expect(blinker!.flashBytes).toBeLessThanOrEqual(blinker!.flashLimit);
  expect(blinkerLog!.flashBytes).toBeGreaterThan(blinker!.flashBytes);
  expect(blinker!.buckets.Led.sramBytes).toBeGreaterThan(0);
  expect(blinker!.buckets["Panio runtime + HAL"].flashBytes).toBeGreaterThan(0);
}

async function verifyDeltaMeasurement(
  board: BoardId,
  report: FirmwareSizeReport,
  paths: E2ePaths,
): Promise<void> {
  const syntheticBaseline: FirmwareSizeReport = {
    version: 1,
    tag: "v0.7.0",
    commit: "cafebabe",
    entries: report.entries.map((entry) => ({
      ...entry,
      sramBytes: entry.sramBytes - 4,
      flashBytes: entry.flashBytes + 16,
      buckets: {
        ...entry.buckets,
        "Panio runtime + HAL": {
          sramBytes: entry.buckets["Panio runtime + HAL"].sramBytes - 4,
          flashBytes: entry.buckets["Panio runtime + HAL"].flashBytes + 16,
        },
      },
    })),
  };
  await Bun.write(paths.baselineJson, JSON.stringify(syntheticBaseline));
  await runScript([
    "measure",
    "--tag",
    "v0.7.1",
    "--commit",
    "deadbeef",
    "--boards",
    board,
    "--baseline",
    paths.baselineJson,
    "--out",
    paths.outJson,
    "--markdown",
    paths.outMd,
  ]);
  const deltaMd = await Bun.file(paths.outMd).text();
  expect(deltaMd).toContain("### Firmware size (vs `v0.7.0`)");
  expect(deltaMd).toContain("+4 B");
  expect(deltaMd).toContain("-16 B");
}

async function verifyBodyUpdate(paths: E2ePaths): Promise<void> {
  await Bun.write(paths.bodyIn, "**Full Changelog**: https://example.com\n");
  await runScript([
    "update-body",
    "--body",
    paths.bodyIn,
    "--section",
    paths.outMd,
    "--out",
    paths.bodyOut,
  ]);
  const updatedOnce = await Bun.file(paths.bodyOut).text();
  expect(updatedOnce).toContain(SIZE_SECTION_START);
  expect(updatedOnce).toContain("### Firmware size (vs `v0.7.0`)");
  expect(updatedOnce).toContain(SIZE_SECTION_END);

  await runScript([
    "update-body",
    "--body",
    paths.bodyOut,
    "--section",
    paths.outMd,
    "--out",
    paths.bodyOut,
  ]);
  expect(await Bun.file(paths.bodyOut).text()).toBe(updatedOnce);
}

const NANO_BUCKETS = normalizeBuckets([
  { name: "Your code", sramBytes: 2, flashBytes: 122 },
  { name: "Led", sramBytes: 4, flashBytes: 42 },
  { name: "panio runtime and HAL", sramBytes: 422, flashBytes: 3_656 },
  { name: "C library", sramBytes: 0, flashBytes: 188 },
]);

const PICO2_BUCKETS = normalizeBuckets([
  { name: "Your code", sramBytes: 2, flashBytes: 108 },
  { name: "Led", sramBytes: 4, flashBytes: 68 },
  { name: "panio runtime and HAL", sramBytes: 964, flashBytes: 2_126 },
  { name: "C library", sramBytes: 884, flashBytes: 934 },
  { name: "Pico SDK", sramBytes: 4_903, flashBytes: 16_718 },
  { name: "Unattributed", sramBytes: 59, flashBytes: 166 },
]);

const BASELINE_REPORT: FirmwareSizeReport = {
  version: 1,
  tag: "v0.7.0",
  commit: "1111111",
  entries: [
    {
      board: "arduino-nano",
      fixture: "blinker",
      sramBytes: 428,
      sramLimit: 2_048,
      flashBytes: 4_008,
      flashLimit: 32_768,
      buckets: NANO_BUCKETS,
    },
    {
      board: "pico2",
      fixture: "blinker",
      sramBytes: 6_816,
      sramLimit: 532_480,
      flashBytes: 20_120,
      flashLimit: 4_194_304,
      buckets: PICO2_BUCKETS,
    },
  ],
};

const CURRENT_REPORT: FirmwareSizeReport = {
  version: 1,
  tag: "v0.7.1",
  commit: "2222222",
  entries: [
    {
      board: "arduino-nano",
      fixture: "blinker",
      sramBytes: 428,
      sramLimit: 2_048,
      flashBytes: 4_020,
      flashLimit: 32_768,
      buckets: {
        ...NANO_BUCKETS,
        "Your code": { sramBytes: 2, flashBytes: 134 },
      },
    },
    {
      board: "pico2",
      fixture: "blinker",
      sramBytes: 6_820,
      sramLimit: 532_480,
      flashBytes: 20_112,
      flashLimit: 4_194_304,
      buckets: {
        ...PICO2_BUCKETS,
        "Panio runtime + HAL": { sramBytes: 968, flashBytes: 2_118 },
      },
    },
  ],
};

describe("normalizeBuckets", () => {
  test("maps Pico SDK and ESP-IDF to Vendor SDK and sums extra groups into Unattributed", () => {
    const rp2 = normalizeBuckets([
      { name: "Pico SDK", sramBytes: 4_903, flashBytes: 16_718 },
      { name: "Radio", sramBytes: 10, flashBytes: 20 },
      { name: "Unattributed", sramBytes: 5, flashBytes: 15 },
    ]);
    expect(rp2["Vendor SDK"]).toEqual({ sramBytes: 4_903, flashBytes: 16_718 });
    expect(rp2.Unattributed).toEqual({ sramBytes: 15, flashBytes: 35 });

    const esp = normalizeBuckets([{ name: "ESP-IDF", sramBytes: 59_447, flashBytes: 170_332 }]);
    expect(esp["Vendor SDK"]).toEqual({ sramBytes: 59_447, flashBytes: 170_332 });
    expect(esp.Unattributed).toEqual({ sramBytes: 0, flashBytes: 0 });
  });
});

describe("renderMarkdown", () => {
  test("renders baseline table and omits Unattributed row when all boards are zero", () => {
    const nanoOnly: FirmwareSizeReport = {
      version: 1,
      tag: "v0.7.1",
      commit: "abc1234",
      entries: [BASELINE_REPORT.entries[0]!],
    };
    expect(renderMarkdown(nanoOnly)).toBe(
      [
        "### Firmware size (baseline)",
        "",
        "#### blinker",
        "",
        "| Bucket | `arduino-nano` |",
        "| --- | ---: |",
        "| Your code | 2 B SRAM / 122 B Flash |",
        "| Led | 4 B / 42 B |",
        "| Panio runtime + HAL | 422 B / 3,656 B |",
        "| C library | 0 B / 188 B |",
        "| Vendor SDK | 0 B / 0 B |",
        "| **Total** | **428 B** (20.9%) / **4,008 B** (12.2%) |",
        "",
      ].join("\n"),
    );
  });

  test("renders non-zero bucket deltas, total 0 B deltas, and includes Unattributed when non-zero", () => {
    expect(renderMarkdown(CURRENT_REPORT, BASELINE_REPORT)).toBe(
      [
        "### Firmware size (vs `v0.7.0`)",
        "",
        "#### blinker",
        "",
        "| Bucket | `arduino-nano` | `pico2` |",
        "| --- | ---: | ---: |",
        "| Your code | 2 B SRAM / 134 B (+12 B) Flash | 2 B SRAM / 108 B Flash |",
        "| Led | 4 B / 42 B | 4 B / 68 B |",
        "| Panio runtime + HAL | 422 B / 3,656 B | 968 B (+4 B) / 2,118 B (-8 B) |",
        "| C library | 0 B / 188 B | 884 B / 934 B |",
        "| Vendor SDK | 0 B / 0 B | 4,903 B / 16,718 B |",
        "| Unattributed | 0 B / 0 B | 59 B / 166 B |",
        "| **Total** | **428 B** (20.9%, 0 B) / **4,020 B** (12.3%, +12 B) | **6,820 B** (1.3%, +4 B) / **20,112 B** (0.5%, -8 B) |",
        "",
      ].join("\n"),
    );
  });

  test("keeps Unattributed row visible when baseline was non-zero and current drops to zero", () => {
    const picoZeroUnattributed: FirmwareSizeReport = {
      version: 1,
      tag: "v0.7.1",
      commit: "3333333",
      entries: [
        {
          ...BASELINE_REPORT.entries[1]!,
          sramBytes: 6_757,
          flashBytes: 19_954,
          buckets: {
            ...PICO2_BUCKETS,
            Unattributed: { sramBytes: 0, flashBytes: 0 },
          },
        },
      ],
    };
    const md = renderMarkdown(picoZeroUnattributed, BASELINE_REPORT);
    expect(md).toContain("| Unattributed | 0 B (-59 B) / 0 B (-166 B) |");
  });
});

describe("upsertSizeSection", () => {
  const sectionA = "### Firmware size (baseline)\n\ntable-a\n";
  const sectionB = "### Firmware size (vs `v0.7.0`)\n\ntable-b\n";

  test("inserts into empty body cleanly and idempotently", () => {
    const first = upsertSizeSection("", sectionA);
    expect(first).toBe(
      `${SIZE_SECTION_START}\n### Firmware size (baseline)\n\ntable-a\n${SIZE_SECTION_END}\n`,
    );
    expect(upsertSizeSection(first, sectionA)).toBe(first);
  });

  test("appends to body without markers and replaces existing markers in-place", () => {
    const initialBody = "## What's Changed\n* fix compiler\n";
    const appended = upsertSizeSection(initialBody, sectionA);
    expect(appended).toBe(
      `## What's Changed\n* fix compiler\n\n${SIZE_SECTION_START}\n### Firmware size (baseline)\n\ntable-a\n${SIZE_SECTION_END}\n`,
    );

    const updated = upsertSizeSection(appended, sectionB);
    expect(updated).toBe(
      `## What's Changed\n* fix compiler\n\n${SIZE_SECTION_START}\n### Firmware size (vs \`v0.7.0\`)\n\ntable-b\n${SIZE_SECTION_END}\n`,
    );
    expect(upsertSizeSection(updated, sectionB)).toBe(updated);

    const surrounded = `before\n\n${SIZE_SECTION_START}\nold\n${SIZE_SECTION_END}\n\nafter\n`;
    expect(upsertSizeSection(surrounded, sectionB)).toBe(
      `before\n\n${SIZE_SECTION_START}\n### Firmware size (vs \`v0.7.0\`)\n\ntable-b\n${SIZE_SECTION_END}\n\nafter\n`,
    );
  });

  test("preserves hand-written notes when a stray unclosed start marker precedes them", () => {
    const bodyWithStray = `intro\n${SIZE_SECTION_START}\nhand-written notes\n`;
    const first = upsertSizeSection(bodyWithStray, sectionA);
    expect(first).toBe(
      `intro\n${SIZE_SECTION_START}\nhand-written notes\n\n${SIZE_SECTION_START}\n### Firmware size (baseline)\n\ntable-a\n${SIZE_SECTION_END}\n`,
    );

    const second = upsertSizeSection(first, sectionB);
    expect(second).toBe(
      `intro\n${SIZE_SECTION_START}\nhand-written notes\n\n${SIZE_SECTION_START}\n### Firmware size (vs \`v0.7.0\`)\n\ntable-b\n${SIZE_SECTION_END}\n`,
    );
  });
});

describe("CLI end-to-end", () => {
  test("fails loudly when --baseline is malformed", async () => {
    const badPath = path.join(workDir, "bad-baseline.json");
    await Bun.write(badPath, '{"tag":"v0.7.0","entries":"nope"}');
    await expect(
      runScript([
        "measure",
        "--tag",
        "v0.7.1",
        "--commit",
        "deadbeef",
        "--baseline",
        badPath,
        "--out",
        path.join(workDir, "unused.json"),
      ]),
    ).rejects.toThrow(/invalid baseline report/);
  });

  test.skipIf(readyBoard === undefined)(
    `measures real ELF SRAM and Flash on ${readyBoard ?? "none"} and updates release body`,
    async () => {
      const board = readyBoard!;
      const paths = makeE2ePaths();
      await runScript([
        "measure",
        "--tag",
        "v0.7.1",
        "--commit",
        "deadbeef",
        "--boards",
        board,
        "--out",
        paths.outJson,
        "--markdown",
        paths.outMd,
      ]);

      const report: FirmwareSizeReport = await Bun.file(paths.outJson).json();
      assertMeasuredReport(report, board);

      const baselineMd = await Bun.file(paths.outMd).text();
      expect(baselineMd).toContain("### Firmware size (baseline)");
      expect(baselineMd).toContain("#### blinker");
      expect(baselineMd).toContain("#### blinker-log");
      expect(baselineMd).toContain(`| Bucket | \`${board}\` |`);

      await verifyDeltaMeasurement(board, report, paths);
      await verifyBodyUpdate(paths);
    },
    120_000,
  );
});
