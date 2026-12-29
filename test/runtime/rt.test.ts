import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Build {
  name: string;
  defines: string[];
  tests: string[];
  cores: number;
  /** `sizeof(panio_rt_t)` on a 64-bit host. The same layout is 312 B on AVR, 844 B on 32-bit MCUs. */
  rtBytes: number;
}

const ROOT = join(import.meta.dir, "../..");
const SOURCES = ["runtime/rt/panio_rt.c", "test/runtime/mock_hal.c", "test/runtime/rt_smoke.c"];
const INCLUDES = ["-Iruntime/include", "-Iruntime/rt", "-Itest/runtime"];
const FLAGS = ["-std=c11", "-Os", "-Wall", "-Wextra", "-Werror", "-Wpedantic"];

const BLE_FIFO = `
#include "mock_hal.h"
#include <assert.h>
#include <string.h>

static panio_rt_t rt;
static unsigned events;
static unsigned event_bytes;

static void count_write(const panio_isr_event_t *event, void *ctx) {
  (void)ctx;
  event_bytes += event->arg0;
  events++;
}

static void full_fifo(void) {
  uint8_t input[244], out[244];
  assert(panio_rt_on_event(&rt, PANIO_EVENT_BLE_WRITE, 0, count_write, NULL));
  for (int i = 1; i <= 5; i++) {
    memset(input, i, sizeof input);
    mock_ble_write(0, input, sizeof input);
  }
  panio_rt_step(&rt);
  assert(events == 4 && event_bytes == 4 * sizeof input);
  assert(panio_hal_ble_char_read(0, out, sizeof out) == sizeof out && out[0] == 5);
  for (int i = 1; i <= 4; i++) {
    memset(input, i, sizeof input);
    assert(panio_hal_ble_char_take_write(0, out, sizeof out) == sizeof out);
    assert(memcmp(out, input, sizeof out) == 0);
  }
}

static void interleaved(void) {
  uint8_t out[32] = {0};
  mock_ble_write(1, "0123456789abcdef0123456789abcdef", 32);
  mock_ble_write(0, "abcd", 4);
  mock_ble_write(1, "z", 1);
  mock_ble_write(0, NULL, 0);
  panio_hal_ble_char_write(0, (const uint8_t *)"new", 3, false);
  assert(panio_hal_ble_char_take_write(0, out, 2) == 2 && memcmp(out, "ab", 3) == 0);
  assert(panio_hal_ble_char_take_write(0, out, sizeof out) == 0);
  assert(panio_hal_ble_char_take_write(0, out, sizeof out) == 3 && memcmp(out, "new", 3) == 0);
  panio_hal_ble_char_write(1, (const uint8_t *)"local", 5, false);
  assert(panio_hal_ble_char_take_write(1, out, 3) == 3 && memcmp(out, "012", 3) == 0);
  assert(panio_hal_ble_char_take_write(1, out, sizeof out) == 1 && out[0] == 'z');
}

static void discard_write(void) {
  uint8_t out = 42;
  mock_ble_write(1, "a", 1);
  mock_ble_write(1, "b", 1);
  mock_ble_write(1, "c", 1);
  assert(panio_hal_ble_char_take_write(1, NULL, 1) == 0);
  assert(panio_hal_ble_char_take_write(1, &out, 0) == 0 && out == 42);
  assert(panio_hal_ble_char_take_write(1, &out, 1) == 1 && out == 'c');
}

static void full_event_ring(void) {
  while (panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_GPIO_EDGE})) {}
  mock_ble_write(1, "lost", 4);
  uint8_t out[4];
  assert(panio_hal_ble_char_read(1, out, 4) == 4 && memcmp(out, "lost", 4) == 0);
  panio_rt_step(&rt);
  mock_ble_write(1, "next", 4);
  assert(panio_hal_ble_char_take_write(1, out, 4) == 4 && memcmp(out, "next", 4) == 0);
}

static void polled_writes(void) {
  uint8_t out;
  assert(panio_rt_on_event(&rt, PANIO_EVENT_BLE_WRITE, 2, count_write, NULL));
  for (unsigned i = 0; i < 4096; i++) {
    mock_ble_write(2, &(uint8_t){(uint8_t)i}, 1);
    panio_rt_step(&rt);
  }
  assert(events == 4096);
  assert(panio_hal_ble_char_read(2, NULL, 0) == 0);
  assert(panio_hal_ble_char_read(2, &out, 1) == 1 && out == 255);
  assert(panio_hal_ble_char_take_write(2, &out, 1) == 1 && out == 255);
  events = event_bytes = 0;
}

int main(void) {
  static const panio_ble_char_def_t chars[] = {
    {.props = PANIO_BLE_PROP_WRITE | PANIO_BLE_PROP_WRITE_FIFO, .max_len = 244},
    {.props = PANIO_BLE_PROP_WRITE | PANIO_BLE_PROP_WRITE_FIFO, .max_len = 32},
    {.props = PANIO_BLE_PROP_WRITE, .max_len = 1},
  };
  mock_reset(0);
  panio_rt_init(&rt);
  panio_hal_ble_configure("test", chars, 3);
  mock_ble_link(true);
  polled_writes();
  full_fifo();
  interleaved();
  discard_write();
  full_event_ring();
  return 0;
}
`;

const SINGLE_CORE_TESTS = [
  "concurrent_tasks",
  "task_slots_are_reused",
  "empty_sleep_slot_returns_to_idle",
  "spinning_task_does_not_starve_timers",
  "every_fires_without_drift",
  "clock_wraparound",
  "gpio_edge_reaches_listener",
  "edge_racing_with_sleep_is_not_lost",
  "watch_fires_only_on_change",
  "conditions_fire_when_they_become_true",
  "until_waits_for_a_condition_or_its_timeout",
  "conditions_only_see_settled_state",
  "conditions_wait_for_tasks_but_not_forever",
  "met_conditions_take_turns",
  "met_conditions_do_not_starve_timers",
  "alarm_that_fires_before_sleep_is_not_lost",
  "async_hal_completion_wakes_task",
  "edge_storm_does_not_drop_task_wakes",
  "channel_blocks_and_wakes_both_ends",
  "channel_len_counts_queued_items",
  "reset_ends_the_run",
  "fits_avr_sram",
];
const DUAL_CORE_TESTS = [
  "worker_events_cross_cores_in_order",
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
  { name: "default", defines: [], tests: SINGLE_CORE_TESTS, cores: 1, rtBytes: 1360 },
  {
    name: "radio",
    defines: ["-DPANIO_USE_WIFI=1", "-DPANIO_USE_BLE=1"],
    tests: [...SINGLE_CORE_TESTS, ...RADIO_TESTS],
    cores: 1,
    rtBytes: 1360,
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
    rtBytes: 688,
  },
  {
    name: "dual-core",
    defines: ["-DPANIO_CORES=2"],
    tests: [...SINGLE_CORE_TESTS, ...DUAL_CORE_TESTS],
    cores: 2,
    rtBytes: 1360,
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

test("BLE write FIFO preserves payloads across wrap, interleaving and dropped events", async () => {
  const source = join(outDir, "ble_fifo.c");
  const binary = join(outDir, "ble_fifo");
  await Bun.write(source, BLE_FIFO);
  const sources = ["runtime/rt/panio_rt.c", "test/runtime/mock_hal.c", source];
  const compiled = run([
    "cc",
    ...FLAGS,
    "-DPANIO_USE_BLE=1",
    ...INCLUDES,
    ...sources,
    "-o",
    binary,
  ]);
  expect(compiled).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  expect(run([binary])).toEqual({ exitCode: 0, stdout: "", stderr: "" });
});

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

test("deep sleep reboots on the first armed source, even across clock wrap", async () => {
  const source = join(outDir, "sleep.c");
  const binary = join(outDir, "sleep");
  await Bun.write(
    source,
    `
#include "mock_hal.h"
#include <assert.h>

_Static_assert(sizeof(panio_rt_t) == 1360, "executor size");
int main(void) {
  jmp_buf reboot;
  mock_reset(UINT32_MAX - 2);
  assert(panio_hal_wake_reason() == PANIO_WAKE_POWER_ON);
  mock.reset_jmp = &reboot;
  mock_gpio_edge_at(1, 2, true);
  panio_sleep_cfg_t cfg = {.timer_ms = 9, .wake_pin = 2, .wake_level = PANIO_WAKE_LEVEL_HIGH};
  if (setjmp(reboot) == 0) panio_hal_deep_sleep(&cfg);
  assert(mock.reset && mock.now_ms == 1 && mock.sleep.wake_pin == 2);
  assert(panio_hal_wake_reason() == PANIO_WAKE_PIN);
  cfg.wake_pin = PANIO_PIN_NONE;
  if (setjmp(reboot) == 0) panio_hal_deep_sleep(&cfg);
  assert(mock.now_ms == 10 && panio_hal_wake_reason() == PANIO_WAKE_TIMER);
  if (setjmp(reboot) == 0) panio_hal_reset();
  assert(panio_hal_wake_reason() == PANIO_WAKE_RESET);
}
`,
  );
  const sources = ["runtime/rt/panio_rt.c", "test/runtime/mock_hal.c", source];
  const compiled = run(["cc", ...FLAGS, ...INCLUDES, ...sources, "-o", binary]);
  expect(compiled).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  expect(run([binary])).toEqual({ exitCode: 0, stdout: "", stderr: "" });
});
