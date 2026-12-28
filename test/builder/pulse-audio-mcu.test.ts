import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { type BoardId, getBoard } from "#boards";
import { buildFirmware, defaultSearch, doctor } from "#builder";

import { linkBuildPackages } from "../link-panio.ts";

const APP = `#include "panio_rt.h"
#if PANIO_USE_PULSE
#include "panio_pulse_proto.h"
static uint16_t tx[32], rx[96], count;
#else
static int16_t samples[256];
#endif

static panio_poll_t transfer(void *frame, const panio_ctx_t *ctx) {
  static panio_err_t err;
  panio_err_t started;
  uint8_t task = ctx->task_id;
  switch ((*(uint8_t *)frame)++) {
#if PANIO_USE_PULSE
    case 0:
      panio_dshot_encode(panio_dshot_pack(48, false, false), 10000000, 300000, false, tx, 32);
      started = panio_hal_pulse_tx_async(4, 10000000, 0, false, tx, 32, task, &err);
      break;
    case 1:
      started = panio_hal_pulse_rx_async(5, 1000000, true, 12000, 200, rx, 96, &count, task, &err);
      break;
    case 2:
      panio_dshot_encode(panio_dshot_pack(48, false, true), 10000000, 300000, true, tx, 32);
      started = panio_hal_pulse_tx_rx_async(4, 10000000, true, tx, 32, 500, 2, rx, 96, &count, task, &err);
      break;
#elif PANIO_USE_AUDIO
    case 0: {
      panio_audio_cfg_t cfg = {PANIO_AUDIO_PDM_RX, 16000, 1, 4, PANIO_PIN_NONE, 5};
      if (panio_hal_audio_open(0, &cfg) != PANIO_OK) return PANIO_POLL_READY;
      started = panio_hal_audio_read_async(0, samples, 256, task, &err);
      break;
    }
    case 1: {
      panio_hal_audio_close(0);
      panio_audio_cfg_t cfg = {PANIO_AUDIO_I2S_RX, 16000, 2, 4, 5, 18};
      if (panio_hal_audio_open(0, &cfg) != PANIO_OK) return PANIO_POLL_READY;
      started = panio_hal_audio_read_async(0, samples, 256, task, &err);
      break;
    }
    case 2: {
      panio_hal_audio_close(0);
      panio_audio_cfg_t cfg = {PANIO_AUDIO_I2S_TX, 16000, 2, 4, 5, 18};
      if (panio_hal_audio_open(1, &cfg) != PANIO_OK) return PANIO_POLL_READY;
      started = panio_hal_audio_write_async(1, samples, 256, task, &err);
      break;
    }
    case 3:
      panio_hal_audio_close(1);
      return PANIO_POLL_READY;
#else
#error Missing feature
#endif
    default: return PANIO_POLL_READY;
  }
  return started == PANIO_OK ? PANIO_POLL_PENDING : PANIO_POLL_READY;
}

int main(void) {
  static panio_rt_t rt;
  static uint8_t step;
  panio_hal_init();
  panio_rt_init(&rt);
  panio_rt_spawn(&rt, transfer, &step);
  panio_rt_run(&rt);
}
`;

const boards: BoardId[] = [
  "esp32",
  "esp32-s3",
  "esp32-c3",
  "esp32-c6",
  "esp32-c5",
  "pico",
  "pico2",
];
const root = await mkdtemp(join(tmpdir(), "panio-pulse-audio-"));
const defaults = defaultSearch();
const search = { ...defaults, cacheDir: root };
await linkBuildPackages(defaults.cacheDir, root);
const readiness = await doctor({ boards, search });

const strict = new Set<string>();
const spawn = Bun.spawn;
function compileStrict(command: string[], options: object) {
  const file = basename(command[command.indexOf("-c") + 1] ?? "");
  if (!/^(?:app|hal_(?:esp32|rp2)_(?:pulse|audio)|panio_(?:pulse_proto|pdm_cic))\.c$/u.test(file)) {
    return spawn(command, options);
  }
  strict.add(file);
  return spawn([...command, "-Wall", "-Wextra", "-Werror"], options);
}

beforeEach(() => {
  strict.clear();
  spyOn(Bun, "spawn").mockImplementation(compileStrict as typeof Bun.spawn);
});
afterEach(() => {
  spyOn(Bun, "spawn").mockRestore();
});
afterAll(async () => {
  await rm(root, { recursive: true });
});

const symbols = {
  pulse: ["tx_async", "rx_async", "tx_rx_async"],
  audio: ["open", "read_async", "write_async", "close"],
};

async function link(board: BoardId, feature: keyof typeof symbols) {
  const outDir = join(root, board, feature);
  const appSource = join(outDir, "app.c");
  await Bun.write(appSource, APP);
  const features = feature === "pulse" ? { pulse: true } : { audio: true };
  const { elfPath } = await buildFirmware({ board, outDir, appSource, features, search });
  const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
  expect(strict.has("app.c")).toBe(true);
  expect(strict.has(`hal_${getBoard(board).hal}_${feature}.c`)).toBe(true);
  expect(strict.has(feature === "pulse" ? "panio_pulse_proto.c" : "panio_pdm_cic.c")).toBe(true);
  for (const name of symbols[feature]) {
    expect(elf.includes(`panio_hal_${feature}_${name}`)).toBe(true);
  }
  expect(elf.includes("panio_hal_pulse_")).toBe(feature === "pulse");
  expect(elf.includes("panio_hal_audio_")).toBe(feature === "audio");
  expect(elf.includes("panio_pdm_cic_process")).toBe(
    feature === "audio" && board !== "esp32" && board !== "esp32-s3",
  );
}

for (const { board, ready } of readiness.boards) {
  for (const feature of ["pulse", "audio"] as const) {
    test.skipIf(!ready)(
      `${board} links ${feature} firmware with -Werror`,
      async () => {
        await link(board, feature);
      },
      120_000,
    );
  }
}

const SDK_HEADERS = [
  "driver/gpio.h",
  "driver/i2s_std.h",
  "driver/i2s_pdm.h",
  "driver/rmt_rx.h",
  "driver/rmt_tx.h",
  "freertos/FreeRTOS.h",
  "freertos/task.h",
  "soc/soc_caps.h",
  "soc/gpio_sig_map.h",
  "esp_rom_gpio.h",
  "esp_timer.h",
  "hal/gpio_ll.h",
  "hardware/claim.h",
  "hardware/clocks.h",
  "hardware/dma.h",
  "hardware/gpio.h",
  "hardware/irq.h",
  "hardware/pio.h",
  "hardware/sync.h",
  "hardware/timer.h",
];

const HOST = `
#include <assert.h>
#include <setjmp.h>
#include <string.h>
#include "panio_hal.h"
#define PANIO_HAL_ESP32_INTERNAL_H
#define PANIO_HAL_RP2_INTERNAL_H
static unsigned wakes;
bool panio_rt_isr_push(panio_isr_event_t event) {
  assert(event.type == PANIO_EVENT_TASK_WAKE && event.id == 7);
  wakes++;
  return true;
}
`;

const ESP = `
typedef int esp_err_t, BaseType_t;
typedef void *TaskHandle_t;
enum { ESP_OK, ESP_ERR_INVALID_ARG, ESP_ERR_INVALID_STATE, ESP_ERR_TIMEOUT, GPIO_NUM_MAX = 40 };
#define GPIO_IS_VALID_GPIO(pin) ((pin) < GPIO_NUM_MAX)
#define GPIO_IS_VALID_OUTPUT_GPIO(pin) GPIO_IS_VALID_GPIO(pin)
#define pdPASS 1
#define pdTRUE 1
#define pdFALSE 0
#define portMAX_DELAY 0xffffffffu
#define pdMS_TO_TICKS(ms) (ms)
#define xPortGetCoreID() 0
#define panio_esp32_push(core, ...) panio_rt_isr_push(__VA_ARGS__)
uint32_t panio_hal_irq_save(void) { return 0; }
void panio_hal_irq_restore(uint32_t state) { assert(!state); }
static void (*entry)(void *);
static void *context;
static jmp_buf blocked;
#define xTaskCreatePinnedToCore(fn, name, size, arg, pri, task, core) \
    (entry = fn, context = arg, *(task) = arg, pdPASS)
static void run_worker(void) {
  if (!setjmp(blocked)) entry(context);
}
`;

const ESP_AUDIO = `
#define SOC_I2S_SUPPORTS_PDM_RX 1
#define SOC_I2S_SUPPORTS_PDM2PCM SOC_I2S_HW_VERSION_1
typedef int i2s_port_t, i2s_slot_mode_t;
enum { I2S_NUM_AUTO = -1, I2S_NUM_0, I2S_NUM_1, I2S_SLOT_MODE_MONO, I2S_SLOT_MODE_STEREO };
#define I2S_GPIO_UNUSED -1
typedef struct { int id; bool auto_clear_after_cb; } i2s_chan_config_t;
typedef struct { int clk_cfg, slot_cfg; struct { int mclk, bclk, ws, dout, din, clk; } gpio_cfg; }
    i2s_std_config_t, i2s_pdm_rx_config_t;
#define I2S_CHANNEL_DEFAULT_CONFIG(port, role) {.id = port}
#define I2S_STD_CLK_DEFAULT_CONFIG(rate) (rate)
#define I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(bits, mode) (mode)
#define I2S_PDM_RX_CLK_DEFAULT_CONFIG(rate) (rate)
#define I2S_PDM_RX_SLOT_PCM_FMT_DEFAULT_CONFIG(...) 0
#define I2S_PDM_RX_SLOT_RAW_FMT_DEFAULT_CONFIG(...) 0
#define i2s_channel_init_std_mode(ch, cfg) ESP_OK
#define i2s_channel_init_pdm_rx_mode(ch, cfg) ESP_OK
#define i2s_channel_enable(ch) ESP_OK

typedef struct { bool taken, disabled; } channel_t;
typedef channel_t *i2s_chan_handle_t;
static channel_t ports[2];
static unsigned elapsed, disabled_at, io_calls, io_offset, notifications;
static int16_t wire[1024];
static bool cancel;

static int i2s_new_channel(i2s_chan_config_t *cfg, channel_t **tx, channel_t **rx) {
  int id = cfg->id == I2S_NUM_AUTO ? 0 : cfg->id;
  if (ports[id].taken) return ESP_ERR_INVALID_STATE;
  ports[id] = (channel_t){.taken = true};
  *(tx ? tx : rx) = &ports[id];
  return ESP_OK;
}
static int i2s_channel_disable(channel_t *ch) {
  assert(ch->taken && !ch->disabled);
  ch->disabled = true;
  disabled_at = elapsed;
  return ESP_OK;
}
static int i2s_del_channel(channel_t *ch) {
  assert(ch->disabled);
  ch->taken = false;
  return ESP_OK;
}
static int io(channel_t *ch, void *dest, const void *src, size_t bytes, size_t *done) {
  assert(ch->taken && !ch->disabled && io_offset + bytes <= sizeof wire);
  io_calls++;
  if (cancel) {
    panio_hal_audio_close(0);
    assert(ch->disabled && ch->taken && !wakes);
    return ESP_ERR_INVALID_STATE;
  }
  memcpy(dest, src, bytes);
  *done = bytes;
  io_offset += bytes;
  return ESP_OK;
}
#define i2s_channel_read(ch, ptr, n, done, timeout) io(ch, ptr, (uint8_t *)wire + io_offset, n, done)
#define i2s_channel_write(ch, ptr, n, done, timeout) io(ch, (uint8_t *)wire + io_offset, ptr, n, done)
#define xTaskNotifyGive(task) (++notifications)
#define vTaskDelay(ticks) (elapsed += (ticks))
#define vTaskDelete(task) ((void)0)
static unsigned ulTaskNotifyTake(int clear, unsigned timeout) {
  if (!notifications) longjmp(blocked, 1);
  unsigned pending = notifications;
  notifications = clear ? 0 : pending - 1;
  return pending;
}

#include "hal_esp32_audio.c"

static panio_audio_cfg_t rx = {PANIO_AUDIO_I2S_RX, 16000, 1, 4, 5, 6};
static panio_audio_cfg_t tx = {PANIO_AUDIO_I2S_TX, 16000, 1, 7, 8, 9};
static panio_audio_cfg_t pdm = {PANIO_AUDIO_PDM_RX, 16000, 1, 10, PANIO_PIN_NONE, 11};

static void two_ports(bool microphone) {
  assert(panio_hal_audio_open(1, &tx) == PANIO_OK);
  assert(ports[1].taken && !ports[0].taken);
  assert(panio_hal_audio_open(0, microphone ? &pdm : &rx) == PANIO_OK);
  assert(ports[0].taken && ports[1].taken);
}
static void mono(bool output) {
  int16_t samples[514];
  for (int i = 0; i < 514; i++) {
    wire[i] = output ? 0 : (i ^ 1);
    samples[i] = output ? i : 0;
  }
  assert(panio_hal_audio_open(0, output ? &tx : &rx) == PANIO_OK);
  panio_err_t err = PANIO_ERR_BUSY;
  if (output) assert(panio_hal_audio_write_async(0, samples, 514, 7, &err) == PANIO_OK);
  else assert(panio_hal_audio_read_async(0, samples, 514, 7, &err) == PANIO_OK);
  run_worker();
  assert(wakes == 1 && err == PANIO_OK && io_offset == sizeof samples);
  for (int i = 0; i < 514; i++) assert(wire[i] == (i ^ 1) && samples[i] == i);
  if (output) assert(panio_hal_audio_write_async(0, samples, 3, 7, &err) == PANIO_ERR_INVALID);
  else assert(panio_hal_audio_read_async(0, samples, 3, 7, &err) == PANIO_ERR_INVALID);
}
static void raw_pdm(void) {
  uint8_t chronological[65 * 8];
  int16_t want[65], got[65];
  for (unsigned i = 0; i < sizeof chronological; i++) chronological[i] = (uint8_t)(13 + 37 * i);
  for (unsigned i = 0; i < sizeof chronological; i++) ((uint8_t *)wire)[i ^ 1] = chronological[i];
  panio_pdm_cic_t cic;
  panio_pdm_cic_init(&cic, true, true);
  panio_pdm_cic_process(&cic, chronological, sizeof chronological, want, 65);
  assert(panio_hal_audio_open(0, &pdm) == PANIO_OK);
  panio_err_t err = PANIO_ERR_BUSY;
  assert(panio_hal_audio_read_async(0, got, 65, 7, &err) == PANIO_OK);
  run_worker();
  assert(err == PANIO_OK && wakes == 1 && !memcmp(got, want, sizeof want));
}
static void drain(void) {
  assert(panio_hal_audio_open(0, &tx) == PANIO_OK);
  int16_t samples[2] = {1, 2};
  panio_err_t err;
  assert(panio_hal_audio_write_async(0, samples, 2, 7, &err) == PANIO_OK);
  run_worker();
  assert(wakes == 1 && err == PANIO_OK);
  panio_hal_audio_close(0);
  run_worker();
  assert(disabled_at == 91 && !ports[0].taken && !ports[1].taken);
}
static void interrupt_io(bool output, bool queued) {
  assert(panio_hal_audio_open(0, output ? &tx : &rx) == PANIO_OK);
  int16_t samples[512] = {0};
  panio_err_t err = PANIO_OK;
  cancel = true;
  if (output) assert(panio_hal_audio_write_async(0, samples, 512, 7, &err) == PANIO_OK);
  else assert(panio_hal_audio_read_async(0, samples, 512, 7, &err) == PANIO_OK);
  if (queued) panio_hal_audio_close(0);
  run_worker();
  assert(err == PANIO_ERR_BUS && wakes == 1 && io_calls == !queued && elapsed == 0);
  assert(!ports[0].taken && !ports[1].taken);
}
int main(int argc, char **argv) {
  assert(argc == 2);
  if (!strcmp(argv[1], "raw")) raw_pdm();
  else if (!strcmp(argv[1], "tx")) mono(true);
  else if (!strcmp(argv[1], "rx")) mono(false);
  else if (!strcmp(argv[1], "pdm")) two_ports(true);
  else if (!strcmp(argv[1], "dual")) two_ports(false);
  else if (!strcmp(argv[1], "drain")) drain();
  else interrupt_io(!strcmp(argv[1], "cancel-tx"), !strcmp(argv[1], "queued"));
}
`;

function hostRun(cmd: string[]) {
  const { exitCode, stderr } = Bun.spawnSync(cmd, { timeout: 10_000 });
  expect({ exitCode, error: stderr.toString() }).toEqual({ exitCode: 0, error: "" });
}

async function buildHost(name: string, program: string) {
  const binary = join(root, name);
  const source = `${binary}.c`;
  await Bun.write(source, HOST + program);
  const runtime = join(import.meta.dir, "../../runtime");
  const includes = ["include", "audio", "pulse", "hal-esp32", "hal-rp2"].map(
    (p) => `-I${join(runtime, p)}`,
  );
  hostRun([
    "cc",
    "-std=c11",
    "-O1",
    "-fsanitize=address,undefined",
    "-fno-sanitize-recover=all",
    "-DPANIO_USE_AUDIO=1",
    "-DPANIO_USE_PULSE=1",
    `-I${root}`,
    ...includes,
    source,
    join(runtime, "audio/panio_pdm_cic.c"),
    "-o",
    binary,
  ]);
  return binary;
}

await Promise.all(SDK_HEADERS.map(async (path) => Bun.write(join(root, path), "")));
const classic = await buildHost("classic", ESP + "#define SOC_I2S_HW_VERSION_1 1\n" + ESP_AUDIO);
const raw = await buildHost("raw", ESP + "#define SOC_I2S_HW_VERSION_1 0\n" + ESP_AUDIO);
test("ESP32 raw PDM follows MSB-first 16-bit samples across chunks", () => hostRun([raw, "raw"]));
for (const direction of ["rx", "tx"]) {
  test(`ESP32 mono ${direction} preserves sample pairs and rejects odd counts`, () =>
    hostRun([classic, direction]));
  test(`ESP32 close cancels busy ${direction} and wakes exactly once`, () =>
    hostRun([classic, `cancel-${direction}`]));
}
test("ESP32 leaves port zero for a PDM microphone", () => hostRun([classic, "pdm"]));
test("ESP32 opens two standard streams on different ports", () => hostRun([classic, "dual"]));
test("ESP32 drains the last TX descriptors before disabling", () => hostRun([classic, "drain"]));
test("ESP32 close cancels a queued read before touching the buffer", () =>
  hostRun([classic, "queued"]));

const ESP_PULSE = `
#define SOC_RMT_MEM_WORDS_PER_CHANNEL 64
#define SOC_RMT_SUPPORT_RX_PINGPONG 0
typedef void *rmt_channel_handle_t, *rmt_encoder_handle_t, *esp_timer_handle_t;
typedef int rmt_tx_done_event_data_t;
typedef struct { int duration0, level0, duration1, level1; } rmt_symbol_word_t;
typedef struct { size_t num_symbols; rmt_symbol_word_t *received_symbols; } rmt_rx_done_event_data_t;
typedef struct { int gpio_num, clk_src, resolution_hz, mem_block_symbols, trans_queue_depth;
  struct { bool init_level, io_loop_back, io_od_mode; } flags;
} rmt_rx_channel_config_t, rmt_tx_channel_config_t;
typedef struct { unsigned signal_range_max_ns; } rmt_receive_config_t;
typedef struct { struct { bool eot_level; } flags; } rmt_transmit_config_t;
typedef struct { unsigned frequency_hz; float duty_cycle; } rmt_carrier_config_t;
typedef struct { bool (*on_recv_done)(void *, const rmt_rx_done_event_data_t *, void *); }
    rmt_rx_event_callbacks_t;
typedef struct { bool (*on_trans_done)(void *, const int *, void *); } rmt_tx_event_callbacks_t;
typedef struct { size_t (*callback)(const void *,size_t,size_t,size_t,rmt_symbol_word_t *,bool *,void *);
  int min_chunk_size; } rmt_simple_encoder_config_t;
typedef struct { void (*callback)(void *); void *arg; const char *name; } esp_timer_create_args_t;
enum { RMT_CLK_SRC_DEFAULT, GPIO_MODE_INPUT, GPIO_MODE_OUTPUT };
static int direction, symbols, tail;
static rmt_rx_event_callbacks_t callbacks;
static void *receiver;
static int gpio_set_direction(int pin, int mode) {
  assert(pin == 4);
  direction = mode;
  return ESP_OK;
}
static int rmt_rx_register_event_callbacks(void *ch, rmt_rx_event_callbacks_t *cb, void *ctx) {
  callbacks = *cb;
  receiver = ctx;
  return ESP_OK;
}
static int rmt_receive(void *ch, rmt_symbol_word_t *data, size_t bytes, void *cfg) {
  assert(bytes >= symbols * sizeof(*data));
  for (int i = 0; i < symbols; i++) data[i] = (rmt_symbol_word_t){20, 1, 23, 0};
  if (tail == 1) data[symbols - 1].duration1 = 0;
  if (tail == 2) data[symbols - 1].duration0 = 0;
  rmt_rx_done_event_data_t event = {symbols, data};
  callbacks.on_recv_done(ch, &event, receiver);
  return ESP_OK;
}
#define gpio_ll_output_disable(...) ((void)0)
#define gpio_set_level(...) ((void)0)
#define esp_rom_gpio_connect_out_signal(...) ((void)0)
#define rmt_new_rx_channel(cfg, ch) (*(ch) = (ch), ESP_OK)
#define panio_esp32_rmt_tx_acquire(cfg, ch) (*(ch) = (ch), ESP_OK)
#define panio_esp32_rmt_tx_release(...) ((void)0)
#define rmt_enable(...) ESP_OK
#define rmt_disable(...) ((void)0)
#define rmt_del_channel(...) ((void)0)
#define rmt_new_simple_encoder(...) ESP_OK
#define rmt_del_encoder(...) ((void)0)
#define rmt_apply_carrier(...) ESP_OK
#define rmt_tx_register_event_callbacks(...) ESP_OK
#define rmt_transmit(...) ESP_OK
#define rmt_tx_wait_all_done(...) ESP_OK
#define esp_timer_get_time() 0
#define esp_timer_start_once(...) ESP_OK
#define esp_timer_stop(...) ((void)0)
#define esp_timer_create(...) ESP_OK
static uint32_t events_pending;
#define xTaskNotifyFromISR(task, bits, ...) (events_pending |= (bits))
#define xTaskNotify(task, bits, ...) (events_pending |= (bits))
static void xTaskNotifyWait(uint32_t clear, uint32_t mask, uint32_t *events, uint32_t timeout) {
  if (!events_pending) longjmp(blocked, 1);
  *events = events_pending;
  events_pending &= ~mask;
}
#include "hal_esp32_pulse.c"

static void capture(panio_err_t expected, uint16_t length) {
  uint16_t rx[150], count = 999;
  panio_err_t err = PANIO_ERR_BUSY;
  assert(panio_hal_pulse_rx_async(4, 1000000, false, 200, 1, rx, 150, &count, 7, &err) == PANIO_OK);
  run_worker();
  assert(err == expected && count == length);
}

int main(int argc, char **argv) {
  uint16_t tx = PANIO_PULSE(1, 20);
  panio_err_t err = PANIO_ERR_BUSY;
  assert(panio_hal_pulse_tx_async(4, 1000000, 0, false, &tx, 1, 7, &err) == PANIO_OK);
  run_worker();
  assert(err == PANIO_OK && direction == GPIO_MODE_OUTPUT);
  symbols = 63;
  capture(PANIO_OK, 126);
  if (!strcmp(argv[1], "pin")) {
    assert(direction == GPIO_MODE_INPUT);
    return 0;
  }
  symbols = 64;
  tail = 2;
  capture(PANIO_OK, 126);
  tail = 1;
  capture(PANIO_OK, 127);
  tail = 0;
  capture(PANIO_ERR_OVERRUN, 0);
}
`;
const rmt = await buildHost("rmt", ESP + ESP_PULSE);
test("RMT capture releases a pin previously driven by TX", () => hostRun([rmt, "pin"]));
test("RMT reports overrun for a full 64-symbol capture without a terminator", () =>
  hostRun([rmt, "full"]));

const RP = `
typedef unsigned uint;
typedef struct { uint32_t txf[1], rxf[1], ctrl, fdebug; } pio_t;
typedef pio_t *PIO;
typedef struct { const uint16_t *instructions; uint length; int origin; } pio_program_t;
typedef int pio_sm_config;
enum { NUM_BANK0_GPIOS = 30, PIO_FDEBUG_TXSTALL_LSB = 0 };
static pio_t device;
static bool claimed;
static bool panio_rp2_pio_claim(const pio_program_t *prog, PIO *pio, uint *sm, uint *offset) {
  assert(!claimed);
  claimed = true;
  *pio = &device;
  *sm = *offset = 0;
  return true;
}
static void panio_rp2_pio_release(const pio_program_t *prog, PIO pio, uint sm, uint offset) {
  assert(claimed && !pio->ctrl);
  claimed = false;
}
#define get_core_num() 0
#define clock_get_hz(...) 125000000u
#define hw_claim_lock() 0
#define hw_claim_unlock(...) ((void)0)
#define save_and_disable_interrupts() 0
#define restore_interrupts(...) ((void)0)
#define __dmb() ((void)0)
#define pio_get_default_sm_config() 0
#define sm_config_set_out_pins(...) ((void)0)
#define sm_config_set_set_pins(...) ((void)0)
#define sm_config_set_in_pins(...) ((void)0)
#define sm_config_set_out_shift(...) ((void)0)
#define sm_config_set_clkdiv(...) ((void)0)
#define sm_config_set_wrap(...) ((void)0)
#define pio_sm_init(...) ((void)0)
#define pio_sm_exec(...) ((void)0)
#define pio_gpio_init(...) ((void)0)
#define pio_sm_set_enabled(pio, sm, on) ((pio)->ctrl = (on))
#define channel_config_set_dreq(...) ((void)0)
`;

const RP_PULSE = `
enum pio_src_dest {pio_isr, pio_y};
typedef int dma_channel_config;
static bool up, down;
static void gpio_set_pulls(uint pin, bool pull_up, bool pull_down) {
  assert(pin == 4);
  up = pull_up;
  down = pull_down;
}
#define pio_encode_set(...) 0
#define pio_encode_irq_wait(...) 0
#define pio_encode_wait_pin(...) 0
#define pio_encode_delay(...) 0
#define pio_encode_jmp(...) 0
#define pio_sm_put(...) ((void)0)
#define sm_config_set_jmp_pin(...) ((void)0)
#define dma_channel_get_default_config(...) 0
#define channel_config_set_read_increment(...) ((void)0)
#define channel_config_set_write_increment(...) ((void)0)
#define channel_config_set_transfer_data_size(...) ((void)0)
#define dma_channel_transfer_from_buffer_now(...) assert(false)
#define dma_channel_configure(...) ((void)0)
#define hardware_alarm_cancel(...) ((void)0)
#define hardware_alarm_set_callback(...) ((void)0)
#define hardware_alarm_unclaim(...) ((void)0)
#define panio_rp2_dma_release(...) ((void)0)
static struct { uint transfer_count; } counter;
#define dma_channel_hw_addr(...) (&counter)
#define pio_sm_is_rx_fifo_empty(...) true
#define pio_get_irq_num(...) 0
#define irq_set_enabled(...) ((void)0)
#define pio_set_irqn_source_enabled(...) ((void)0)
#define pio_interrupt_clear(...) ((void)0)
#define irq_clear(...) ((void)0)
#define irq_remove_handler(...) ((void)0)
#define gpio_put(...) ((void)0)
#define gpio_set_dir(...) ((void)0)
#define gpio_set_function(...) ((void)0)
#define pio_interrupt_get(...) true
#define irq_set_exclusive_handler(...) ((void)0)
#define irq_has_handler(...) false
#define panio_rp2_dma_claim(...) 0
#define hardware_alarm_claim_unused(...) 0
#define hardware_alarm_set_target(...) false
#define hardware_alarm_force_irq(...) ((void)0)
#include "hal_rp2_pulse.c"

int main(void) {
  uint16_t rx[8], count, tx[] = {7, PANIO_PULSE(1, 10)};
  assert(panio_hal_pulse_rx_async(4, 1000000, false, 50, 5, rx, 8, &count, 7, NULL) == PANIO_OK);
  assert(!up && down);
  on_pio();
  assert(panio_hal_pulse_tx_rx_async(4, 1000000, true, tx, 2, 50, 5, rx, 8, &count, 7, NULL) == PANIO_OK);
  assert(up && !down);
  on_pio();
}
`;
const pulls = await buildHost("pulls", RP + RP_PULSE);
test("RP2 pulls RX and bidirectional lines to the idle level", () => hostRun([pulls]));

const RP_AUDIO = `
#define sm_config_set_sideset(...) ((void)0)
#define sm_config_set_sideset_pins(...) ((void)0)
#define sm_config_set_fifo_join(...) ((void)0)
#define sm_config_set_in_shift(...) ((void)0)
#define pio_sm_set_consecutive_pindirs(...) ((void)0)
#define gpio_deinit(...) ((void)0)
enum { DMA_SIZE_16 = 2, DMA_SIZE_32 = 4, DMA_CH0_CTRL_TRIG_EN_BITS = 1 };
typedef struct { uint next, width, wrap; bool wrap_write, inc_read, inc_write; } dma_channel_config;
typedef struct {
  dma_channel_config cfg;
  void (*irq)(uint8_t, void *);
  void *ctx;
  const volatile void *src;
  volatile void *dst;
  uint count, al1_ctrl;
  bool enabled, aborted;
} dma_t;
static dma_t channels[2];
static int running = -1, available = 2;
static int panio_rp2_dma_claim(void (*cb)(uint8_t,void *), void *ctx) {
  for (int i = 0; i < available; i++) {
    if (channels[i].irq) continue;
    channels[i] = (dma_t){.irq = cb, .ctx = ctx, .enabled = true};
    return i;
  }
  return -1;
}
static void panio_rp2_dma_release(int ch) {
  assert(channels[ch].irq);
  if (running >= 0) {
    assert(channels[0].aborted && channels[1].aborted);
    running = -1;
  }
  channels[ch] = (dma_t){0};
}
#define dma_channel_hw_addr(ch) (&channels[ch])
#define hw_clear_bits(addr, bits) (*(addr) &= ~(bits))
#define dma_irqn_set_channel_enabled(core, ch, on) (channels[ch].enabled = (on))
#define dma_channel_get_default_config(ch) ((dma_channel_config){.next = ch})
#define channel_config_set_read_increment(c, on) ((c)->inc_read = (on))
#define channel_config_set_write_increment(c, on) ((c)->inc_write = (on))
#define channel_config_set_chain_to(c, ch) ((c)->next = (ch))
#define channel_config_set_ring(c, write, bits) ((c)->wrap_write = (write), (c)->wrap = 1u << (bits))
#define channel_config_set_transfer_data_size(c, size) ((c)->width = (size))
#define dma_channel_start(ch) (running = (ch))
static void dma_channel_configure(uint ch, dma_channel_config *cfg, volatile void *dst,
                                  const volatile void *src, uint count, bool start) {
  channels[ch].cfg = *cfg;
  channels[ch].src = src;
  channels[ch].dst = dst;
  channels[ch].count = count;
  channels[ch].al1_ctrl = 1;
  if (start) running = ch;
}
static void dma_channel_abort(uint ch) {
  for (int i = 0; i < 2; i++) assert(!channels[i].enabled && !channels[i].al1_ctrl);
  channels[ch].aborted = true;
}
static int16_t wire[8192];
static uint8_t raw[8192];
static uint position;
static uint64_t now;
static void tick(void) {
  assert(device.ctrl && running >= 0);
  uint done = running;
  dma_t *dma = &channels[done];
  uint bytes = dma->count * dma->cfg.width;
  assert(bytes && dma->enabled && dma->al1_ctrl && dma->cfg.wrap == bytes);
  assert(dma->cfg.inc_read == !dma->cfg.wrap_write && dma->cfg.inc_write == dma->cfg.wrap_write);
  if (dma->dst == device.txf) {
    assert(!dma->cfg.wrap_write && (uintptr_t)dma->src % bytes == 0);
    memcpy(wire + position, (const void *)dma->src, bytes);
    position += dma->count;
  } else {
    assert(dma->src == device.rxf && dma->cfg.wrap_write && (uintptr_t)dma->dst % bytes == 0);
    if (dma->cfg.width == 4) {
      memcpy((void *)dma->dst, raw + position, bytes);
      position += bytes;
    } else {
      int16_t *pcm = (int16_t *)dma->dst;
      for (uint i = 0; i < dma->count; i++) pcm[i] = ++position;
    }
  }
  running = dma->cfg.next;
  assert(running != (int)done && channels[running].al1_ctrl);
  dma->irq(done, dma->ctx);
  now += 1000;
}
#define time_us_64() (now++)
#define tight_loop_contents() tick()
#include "hal_rp2_audio.c"

static void start(panio_audio_mode_t mode) {
  panio_audio_cfg_t cfg = {mode, 16000, mode == PANIO_AUDIO_PDM_RX ? 1 : 2, 4, 5, 6};
  assert(panio_hal_audio_open(0, &cfg) == PANIO_OK);
  assert(device.ctrl && running >= 0 && channels[0].irq && channels[1].irq);
}
static void stop(void) {
  panio_hal_audio_close(0);
  assert(!claimed && !device.ctrl && running == -1 && !channels[0].irq && !channels[1].irq);
}
static void wait_for(uint goal) {
  for (uint i = 0; i < 20 && wakes < goal; i++) tick();
  assert(wakes == goal);
}
static void capture(bool pdm) {
  int16_t samples[386], want[386];
  for (uint i = 0; i < sizeof raw; i++) raw[i] = (uint8_t)(17 * i + i / 11);
  if (pdm) {
    panio_pdm_cic_t cic;
    panio_pdm_cic_init(&cic, false, true);
    panio_pdm_cic_process(&cic, raw, sizeof raw, want, 386);
  } else {
    for (int i = 0; i < 386; i++) want[i] = i + 1;
  }
  start(pdm ? PANIO_AUDIO_PDM_RX : PANIO_AUDIO_I2S_RX);
  panio_err_t err = PANIO_ERR_BUSY;
  assert(panio_hal_audio_read_async(0, samples, 10, 7, &err) == PANIO_OK);
  wait_for(1);
  assert(err == PANIO_OK);
  tick();
  assert(panio_hal_audio_read_async(0, samples + 10, 376, 7, &err) == PANIO_OK);
  wait_for(2);
  assert(err == PANIO_OK && !memcmp(samples, want, sizeof want));
  assert(panio_hal_audio_read_async(0, samples, 386, 7, &err) == PANIO_OK);
  assert(panio_hal_audio_read_async(0, samples, 2, 7, NULL) == PANIO_ERR_BUSY);
  stop();
  assert(err == PANIO_ERR_BUS && wakes == 3);
}
static void playback(void) {
  int16_t samples[386];
  for (int i = 0; i < 386; i++) samples[i] = i + 1;
  start(PANIO_AUDIO_I2S_TX);
  tick();
  tick();
  panio_err_t err = PANIO_ERR_BUSY;
  assert(panio_hal_audio_write_async(0, samples, 266, 7, &err) == PANIO_OK);
  wait_for(1);
  assert(err == PANIO_OK);
  assert(panio_hal_audio_write_async(0, samples + 266, 120, 7, &err) == PANIO_OK);
  wait_for(2);
  memset(samples, 0, sizeof samples);
  stop();
  uint first = 0;
  while (first < position && !wire[first]) first++;
  assert(first + 386 <= position && wakes == 2);
  for (uint i = 0; i < 386; i++) assert(wire[first + i] == i + 1);
  for (uint i = first + 386; i < position; i++) assert(!wire[i]);
}
static void exhausted(void) {
  available = 1;
  panio_audio_cfg_t cfg = {PANIO_AUDIO_I2S_RX, 16000, 1, 4, 5, 6};
  assert(panio_hal_audio_open(0, &cfg) == PANIO_ERR_BUSY);
  assert(!claimed && !channels[0].irq && !device.ctrl);
  available = 2;
  start(PANIO_AUDIO_I2S_RX);
  stop();
}
int main(int argc, char **argv) {
  assert(argc == 2);
  if (!strcmp(argv[1], "exhausted")) exhausted();
  else if (!strcmp(argv[1], "tx")) playback();
  else capture(!strcmp(argv[1], "pdm"));
}
`;
const ring = await buildHost("ring", RP + RP_AUDIO);
for (const mode of ["rx", "tx", "pdm"]) {
  test(`RP2 ${mode} clocks both DMA banks across partial buffers and releases them on close`, () =>
    hostRun([ring, mode]));
}
test("RP2 releases PIO and the first DMA channel if the second is busy", () =>
  hostRun([ring, "exhausted"]));
