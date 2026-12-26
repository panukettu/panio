import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Build {
  name: string;
  defines: string[];
  tests: string[];
  cores: number;
  /** `sizeof(panio_rt_t)` on a 64-bit host. The same layout is 313 B on AVR, 916 B on 32-bit MCUs. */
  rtBytes: number;
}

const ROOT = join(import.meta.dir, "../..");
const SOURCES = ["runtime/rt/panio_rt.c", "test/runtime/mock_hal.c", "test/runtime/rt_smoke.c"];
const INCLUDES = ["-Iruntime/include", "-Iruntime/rt", "-Itest/runtime"];
const FLAGS = ["-std=c11", "-Os", "-Wall", "-Wextra", "-Werror", "-Wpedantic"];

const SINGLE_CORE_TESTS = [
  "concurrent_tasks",
  "task_slots_are_reused",
  "spinning_task_does_not_starve_timers",
  "every_fires_without_drift",
  "clock_wraparound",
  "gpio_edge_reaches_listener",
  "edge_racing_with_sleep_is_not_lost",
  "watch_fires_only_on_change",
  "async_hal_completion_wakes_task",
  "edge_storm_does_not_drop_task_wakes",
  "channel_blocks_and_wakes_both_ends",
  "channel_len_counts_queued_items",
  "reset_ends_the_run",
  "fits_avr_sram",
];
const DUAL_CORE_TESTS = [
  "dirty_bit_crosses_cores",
  "channel_streams_across_cores",
  "channel_len_is_exact_at_both_ends_across_cores",
];
const RADIO_TESTS = [
  "wifi_link_and_http",
  "wifi_errors_reach_the_task",
  "ble_advertises_and_exchanges_values",
];

const BUILDS: Build[] = [
  { name: "default", defines: [], tests: SINGLE_CORE_TESTS, cores: 1, rtBytes: 1560 },
  {
    name: "radio",
    defines: ["-DPANIO_USE_WIFI=1", "-DPANIO_USE_BLE=1"],
    tests: [...SINGLE_CORE_TESTS, ...RADIO_TESTS],
    cores: 1,
    rtBytes: 1560,
  },
  {
    name: "avr-sized",
    defines: [
      "-DPANIO_AVR_SIZED",
      "-DPANIO_MAX_TASKS=8",
      "-DPANIO_MAX_WATCHERS=8",
      "-DPANIO_MAX_EVENTS=8",
      "-DPANIO_MAX_TIMERS=4",
      "-DPANIO_ISR_RING_CAP=16",
    ],
    tests: SINGLE_CORE_TESTS,
    cores: 1,
    rtBytes: 792,
  },
  {
    name: "dual-core",
    defines: ["-DPANIO_CORES=2"],
    tests: [...SINGLE_CORE_TESTS, ...DUAL_CORE_TESTS],
    cores: 2,
    rtBytes: 1560,
  },
];

let outDir: string;

beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), "panio-rt-"));
});

afterAll(async () => {
  await rm(outDir, { recursive: true });
});

function run(cmd: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { cwd: ROOT, timeout: 10_000 });
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

test.each(BUILDS)(
  "panio-rt smoke: $name",
  ({ name, defines, tests, cores, rtBytes }) => {
    const binary = join(outDir, name);
    const compiled = run(["cc", ...FLAGS, ...defines, ...INCLUDES, ...SOURCES, "-o", binary]);
    expect(compiled).toEqual({ exitCode: 0, stdout: "", stderr: "" });

    const { exitCode, stdout } = run([binary]);
    console.log(`[${name}]\n${stdout}`);
    expect(stdout).not.toContain("FAIL");
    for (const passed of tests) expect(stdout).toContain(`ok ${passed}\n`);
    expect(stdout).toContain(`\nsizeof(panio_rt_t)=${rtBytes} avr<=`);
    expect(stdout).toEndWith(`PASS cores=${cores}\n`);
    expect(exitCode).toBe(0);
  },
  30_000,
);
