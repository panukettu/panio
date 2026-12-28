import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import {
  COMMON_FLAGS,
  boardFlags,
  buildFirmware,
  defaultSearch,
  doctor,
  parseElf32,
} from "#builder";

import { linkBuildPackages } from "../link-panio.ts";

const APP = `#include "panio_rt.h"

_Static_assert(PANIO_STEPPER_MAX_SLOTS == 4, "axis count");
static panio_rt_t rt;

static panio_poll_t drive(void *frame, const panio_ctx_t *ctx) {
  static panio_err_t result;
  uint8_t *state = frame;
  if (!*state) {
    if (panio_hal_stepper_configure(3, 4, 5, PANIO_PIN_NONE, true, false) != PANIO_OK)
      return PANIO_POLL_READY;
    panio_hal_stepper_set_enabled(3, true);
    panio_hal_stepper_set_position(3, 120);
    *state = 1;
    if (panio_hal_stepper_move_async(3, -120, 600, 800, ctx->task_id, &result) == PANIO_OK)
      return PANIO_POLL_PENDING;
  }
  if (result != PANIO_OK || panio_hal_stepper_position(3)) panio_hal_stepper_stop(3, false);
  panio_hal_stepper_set_enabled(3, false);
  return PANIO_POLL_READY;
}

int main(void) {
  static uint8_t state;
  panio_hal_init();
  panio_rt_init(&rt);
  panio_rt_spawn(&rt, drive, &state);
  panio_rt_run(&rt);
}
`;

const BOARDS: BoardId[] = [
  "esp32",
  "esp32-s3",
  "esp32-c3",
  "esp32-c6",
  "esp32-c5",
  "pico",
  "pico2",
  "arduino-nano",
  "arduino-micro",
  "arduino-uno-v2",
];
const FEATURES = { stepper: true };
const STRICT = ["-Wall", "-Wextra", "-Werror"];
const workDir = await mkdtemp(join(tmpdir(), "panio-stepper-mcu-"));
const defaults = defaultSearch();
const search = { ...defaults, cacheDir: workDir };
await linkBuildPackages(defaults.cacheDir, workDir);
const report = await doctor({ boards: BOARDS, search });

const spawn = Bun.spawn;
const strictSources = new Set<string>();

function strictCompile(command: string[], options: object) {
  const source = basename(command[command.indexOf("-c") + 1] ?? "");
  if (source.endsWith(".c") && !command.includes("-w")) {
    strictSources.add(source);
    return spawn([...command, ...STRICT], options);
  }
  return spawn(command, options);
}

beforeEach(() => {
  strictSources.clear();
  spyOn(Bun, "spawn").mockImplementation(strictCompile as typeof Bun.spawn);
});

afterEach(() => {
  spyOn(Bun, "spawn").mockRestore();
});

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

// The AVR build plan currently omits features when selecting sources and flags.
async function linkAvr(board: BoardId, appSource: string, outDir: string) {
  const gcc = report.toolchains.find(({ id }) => id === "avr-gcc")?.installed;
  if (!gcc) throw new Error("Missing avr-gcc");
  const { cpu, defines, link } = boardFlags(getBoard(board), FEATURES);
  const runtime = join(import.meta.dir, "../../runtime");
  const elfPath = join(outDir, `${board}.elf`);
  const result = Bun.spawnSync([
    join(gcc.root, "bin/avr-gcc"),
    ...COMMON_FLAGS,
    ...STRICT,
    ...cpu,
    ...defines,
    ...link,
    `-I${runtime}/include`,
    `-I${runtime}/rt`,
    `-I${runtime}/motion`,
    appSource,
    join(runtime, "rt/panio_rt.c"),
    join(runtime, "rt/panio_heap.c"),
    join(runtime, "hal-avr/hal_avr.c"),
    join(runtime, "motion/panio_stepper_ramp.c"),
    join(runtime, "hal-avr/hal_avr_stepper.c"),
    "-lm",
    "-o",
    elfPath,
  ]);
  if (!result.success) throw new Error(result.stderr.toString());
  return { elfPath, ...parseElf32(await Bun.file(elfPath).bytes(), "avr") };
}

async function linkFirmware(board: BoardId) {
  const outDir = join(workDir, board);
  const appSource = join(outDir, "app.c");
  await Bun.write(appSource, APP);
  if (getBoard(board).hal === "avr") return linkAvr(board, appSource, outDir);
  const image = await buildFirmware({ board, appSource, outDir, features: FEATURES, search });
  expect(strictSources).toContain(`hal_${getBoard(board).hal}_stepper.c`);
  expect(strictSources).toContain("panio_stepper_ramp.c");
  expect(strictSources).toContain("app.c");
  return image;
}

for (const { board, ready } of report.boards) {
  if (getBoard(board).hal === "avr") {
    test.skipIf(!ready)(
      `${board} links PWM without the stepper with -Werror`,
      async () => {
        const outDir = join(workDir, board, "wired");
        const appSource = join(outDir, "app.c");
        await Bun.write(
          appSource,
          `#include "panio_rt.h"
int main(void) {
  panio_hal_init();
  return panio_hal_pwm_configure(9, 1000);
}
`,
        );
        const { elfPath } = await buildFirmware({ board, appSource, outDir, search });
        expect(strictSources).toContain("hal_avr.c");
        const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
        expect(elf.includes("panio_hal_pwm_configure")).toBe(true);
        expect(elf.includes("panio_hal_stepper_")).toBe(false);
      },
      60_000,
    );
  }

  test.skipIf(!ready)(
    `${board} links the stepper HAL and ramp with -Werror`,
    async () => {
      const { elfPath, flashBytes, sramBytes } = await linkFirmware(board);
      const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
      expect(elf.includes("panio_hal_stepper_move_async")).toBe(true);
      expect(elf.includes("panio_stepper_ramp_step")).toBe(true);
      expect(flashBytes).toBeLessThan(getBoard(board).flashBytes);
      expect(sramBytes).toBeLessThan(getBoard(board).sramBytes);
    },
    120_000,
  );
}

async function runHost(hal: "esp32" | "rp2" | "avr", headers: string[], source: string) {
  const dir = join(workDir, `host-${hal}`);
  const runtime = join(import.meta.dir, "../../runtime");
  for (const header of headers) await Bun.write(join(dir, header), "");
  const app = join(dir, "app.c");
  const binary = join(dir, "app");
  await Bun.write(app, source);
  const build = Bun.spawnSync([
    "cc",
    ...COMMON_FLAGS,
    ...STRICT,
    "-DPANIO_USE_STEPPER=1",
    `-DPANIO_CORES=${hal === "avr" ? 1 : 2}`,
    `-I${dir}`,
    `-I${runtime}/include`,
    `-I${runtime}/motion`,
    `-I${runtime}/hal-${hal}`,
    app,
    join(runtime, "motion/panio_stepper_ramp.c"),
    "-o",
    binary,
  ]);
  if (!build.success) throw new Error(build.stderr.toString());
  const run = Bun.spawnSync([binary]);
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
}

const AVR_HOST = `#include <assert.h>
#include "panio_hal.h"

#define __AVR_ATmega328P__ 1
#define F_CPU 16000000UL
#define _BV(bit) (1u << (bit))
#define ISR(vector) void vector(void)
#define _delay_us(us) (now += (us))
#define cli() ((void)0)
#define sei() ((void)0)
enum { OCIE1A = 1, OCF1A = 1, CS11 = 1, WGM12 = 3, EN = 4 };
static uint8_t TIMSK1, TIFR1, TCCR1A, TCCR1B;
static uint16_t TCNT1, OCR1A;
static uint32_t now, alarm;
static bool pwm, woken, driven, latch, glitched;
static int wakes;

uint32_t panio_hal_irq_save(void) { return 0; }
void panio_hal_irq_restore(uint32_t state) { (void)state; }
uint32_t panio_hal_now_us(void) { return now; }
uint32_t panio_hal_now_ms(void) { return now / 1000; }
void panio_hal_arm_alarm_ms(uint32_t ms) { alarm = ms; }
bool panio_avr_timer1_pwm_claimed(void) { return pwm; }
bool panio_rt_isr_push(panio_isr_event_t event) {
  assert(event.type == PANIO_EVENT_TASK_WAKE && event.id == 7);
  wakes++;
  return true;
}
void panio_avr_push(panio_isr_event_t event) {
  panio_rt_isr_push(event);
  woken = true;
}
void panio_avr_output(uint8_t pin, bool high) {
  if (pin != EN) return;
  latch = high;
  driven = true;
  if (!latch) glitched = true;
}
void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  (void)pull;
  if (mode == PANIO_GPIO_OUTPUT) panio_avr_output(pin, false);
  else if (pin == EN) driven = false;
}
void panio_hal_gpio_write(uint8_t pin, bool high) {
  if (pin == EN) latch = high;
}

#include "hal_avr_stepper.c"

int main(void) {
  panio_err_t result = PANIO_ERR_BUSY;
  assert(panio_hal_stepper_configure(0, 2, 3, EN, false, true) == PANIO_OK);
  assert(driven && latch && !glitched);
  pwm = true;
  assert(panio_hal_stepper_move_async(0, 1, 1000, 0, 7, &result) == PANIO_ERR_BUSY);
  assert(!TIMSK1 && !wakes);
  pwm = false;
  panio_hal_arm_alarm_ms(500);
  assert(panio_hal_stepper_move_async(0, 1, 1000, 0, 7, &result) == PANIO_OK);
  assert(TIMSK1 & _BV(OCIE1A));
  now = 1000;
  TIMER1_COMPA_vect();
  assert(!TIMSK1 && result == PANIO_OK && panio_hal_stepper_position(0) == 1);
  assert(woken && wakes == 1 && alarm == 500);
}
`;

test("AVR keeps EN high, respects zero-duty PWM and wakes without replacing an alarm", async () => {
  await runHost("avr", ["avr/interrupt.h", "avr/io.h", "util/delay.h"], AVR_HOST);
});

const RP2_HOST = `#include <assert.h>
#include "panio_hal.h"

typedef unsigned int uint;
typedef uint spin_lock_t;
enum { NUM_BANK0_GPIOS = 30, GPIO_OUT = 1, FREE_LOCK = 24 };
static uint core, claims, wakes;
static spin_lock_t claimed_lock;
static bool output[32], latch[32], enabled_during_setup;
static uint64_t now, target;
static bool forced, miss_retry;
static void (*callback)(uint);

int spin_lock_claim_unused(bool required) { assert(required); claims++; return FREE_LOCK; }
spin_lock_t *spin_lock_instance(uint id) { assert(id == FREE_LOCK); return &claimed_lock; }
uint32_t spin_lock_blocking(spin_lock_t *lock) { assert(!*lock); return ++*lock; }
void spin_unlock(spin_lock_t *lock, uint32_t irq) { assert(*lock == irq); *lock = 0; }

void gpio_set_dir(uint pin, bool out) {
  output[pin] = out;
  if (pin == 4 && out && !latch[pin]) enabled_during_setup = true;
}
void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  (void)pull;
  latch[pin] = false;
  gpio_set_dir(pin, mode == PANIO_GPIO_OUTPUT);
}
void gpio_put(uint pin, bool high) { latch[pin] = high; }
#define gpio_set_mask(mask) assert(!(mask))
#define gpio_clr_mask(mask) ((void)(mask))
#define busy_wait_us_32(us) (now += (us))
uint get_core_num(void) { return core; }
uint64_t time_us_64(void) { return now; }
#define from_us_since_boot(us) (us)
#define hardware_alarm_claim_unused(required) 0
#define hardware_alarm_set_callback(id, fn) (callback = (fn))
#define hardware_alarm_cancel(id) (target = 0)
#define hardware_alarm_unclaim(id) ((void)(id))
#define hardware_alarm_force_irq(id) (forced = true)
bool hardware_alarm_set_target(uint id, uint64_t at) {
  assert(id == 0);
  if (at <= now) return true;
  target = at;
  if (core == 1 && miss_retry) {
    now = at;
    return true;
  }
  return false;
}
bool panio_rt_isr_push(panio_isr_event_t event) {
  assert(core == 0 && event.type == PANIO_EVENT_TASK_WAKE && event.id == 7);
  wakes++;
  return true;
}

#include "hal_rp2_stepper.c"

static void stop_before_wrap(bool late) {
  now = UINT32_MAX - 100;
  wakes = 0;
  forced = false;
  miss_retry = late;
  panio_err_t result = PANIO_ERR_BUSY;
  assert(panio_hal_stepper_move_async(0, 1, 1, 0, 7, &result) == PANIO_OK);
  assert(target > UINT32_MAX);
  core = 1;
  panio_hal_stepper_stop(0, false);
  assert(forced == late);
  core = 0;
  // The SDK gates even a forced IRQ on the stored high word.
  now += 10;
  if ((forced || (!late && now >= target)) && (now >> 32) >= (target >> 32)) callback(0);
  assert(wakes == 1 && result == PANIO_OK && !callback);
  assert(panio_hal_stepper_position(0) == 0);
}

int main(void) {
  assert(panio_hal_stepper_configure(0, 2, 3, 4, false, true) == PANIO_OK);
  assert(output[4] && latch[4] && !enabled_during_setup);
  stop_before_wrap(false);
  stop_before_wrap(true);
  assert(claims == 1);
}
`;

test("RP2 leaves active-low EN disabled and wakes the owner before the timer wraps", async () => {
  await runHost("rp2", ["hardware/gpio.h", "hardware/sync.h", "hardware/timer.h"], RP2_HOST);
});

const ESP32_HOST = `#include <assert.h>
#include "panio_hal.h"

#define IRAM_ATTR
typedef int _lock_t, ledc_mode_t, ledc_timer_t, ledc_channel_t, esp_err_t, spi_host_device_t;
typedef int rmt_tx_channel_config_t, rmt_channel_handle_t, gptimer_alarm_event_data_t;
typedef void *gptimer_handle_t;
typedef struct { int mode; uint64_t pin_bit_mask; } gpio_config_t;
typedef struct { int clk_src, direction, resolution_hz; } gptimer_config_t;
typedef struct { uint64_t alarm_count; } gptimer_alarm_config_t;
typedef struct {
  bool (*on_alarm)(gptimer_handle_t, const gptimer_alarm_event_data_t *, void *);
} gptimer_event_callbacks_t;
enum { ESP_OK, GPIO_MODE_OUTPUT, GPTIMER_CLK_SRC_DEFAULT, GPTIMER_COUNT_UP, GPIO_NUM_MAX = 40 };
static uint8_t core, wakes;
static bool masked;
static uint64_t now, target;
static gptimer_event_callbacks_t registered;
static panio_err_t results[6];

#define _lock_acquire(lock) ((void)(lock))
#define _lock_release(lock) ((void)(lock))
#define GPIO_IS_VALID_OUTPUT_GPIO(pin) ((pin) < 34)
#define gpio_config(pins) ((void)(pins), ESP_OK)
#define gpio_set_level(pin, level) ((void)(pin), (void)(level))
void esp_rom_delay_us(uint32_t us) { now += us; }
#define gptimer_new_timer(cfg, out) ((void)(cfg), *(out) = &registered, ESP_OK)
#define gptimer_register_event_callbacks(h, cb, ctx) (registered = *(cb), ESP_OK)
#define gptimer_enable(h) ESP_OK
#define gptimer_start(h) ESP_OK
#define gptimer_disable(h) ((void)(h))
#define gptimer_del_timer(h) ((void)(h))
#define gptimer_get_raw_count(h, out) (*(out) = now)
void gptimer_set_alarm_action(gptimer_handle_t h, const gptimer_alarm_config_t *alarm) {
  assert(h && masked);
  target = alarm ? alarm->alarm_count : 0;
}

uint8_t panio_hal_core_id(void) { return core; }
uint32_t panio_hal_irq_save(void) { assert(!masked); masked = true; return 1; }
void panio_hal_irq_restore(uint32_t irq) { assert(masked && irq == 1); masked = false; }
void panio_esp32_push(uint8_t owner, panio_isr_event_t event) {
  assert(!masked && !target);
  assert(event.type == PANIO_EVENT_TASK_WAKE && event.id < 6);
  assert(owner == (event.id & 1) && results[event.id] == PANIO_OK);
  assert(!(wakes & (1u << event.id)));
  wakes |= 1u << event.id;
}

#include "hal_esp32_stepper.c"

static void start(uint8_t slot, uint8_t task, int32_t steps) {
  core = task & 1;
  results[task] = PANIO_ERR_BUSY;
  assert(panio_hal_stepper_move_async(slot, steps, 1000, 0, task, &results[task]) == PANIO_OK);
}

int main(void) {
  for (uint8_t i = 0; i < 4; i++) {
    assert(panio_hal_stepper_configure(i, i, i + 4, PANIO_PIN_NONE, false, false) == PANIO_OK);
  }
  start(0, 0, 0);
  assert(wakes == 1);
  start(0, 1, 2);
  core = 0;
  panio_hal_stepper_stop(0, false);
  assert(wakes == 3);
  for (uint8_t i = 0; i < 4; i++) start(i, i + 2, 1);
  assert(wakes == 3 && target == 1000);
  now = target;
  registered.on_alarm(&registered, NULL, NULL);
  assert(wakes == 63);
}
`;

test("ESP32 restores IRQs before waking zero, stopped and four coincident moves", async () => {
  await runHost(
    "esp32",
    [
      "sys/lock.h",
      "driver/ledc.h",
      "driver/rmt_tx.h",
      "driver/spi_master.h",
      "driver/gpio.h",
      "driver/gptimer.h",
      "esp_attr.h",
      "esp_rom_sys.h",
    ],
    ESP32_HOST,
  );
});
