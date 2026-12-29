import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type BoardId, getBoard } from "#boards";
import { type BuildFeatures, buildFirmware, defaultSearch, doctor } from "#builder";

import { linkBuildPackages } from "../link-panio.ts";

const APP = `#include "panio_rt.h"

_Static_assert(sizeof(panio_rt_t) == 844, "executor size");
static panio_rt_t rt;

static panio_poll_t advertise(void *frame, const panio_ctx_t *ctx) {
  static panio_ble_err_t err;
  uint8_t *step = frame;
  if ((*step)++ > 0) return PANIO_POLL_READY;
  panio_hal_ble_start_adv_async(ctx->task_id, &err);
  return PANIO_POLL_PENDING;
}

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
#define RADAR "0000fff0-0000-1000-8000-00805f9b34fb"

static panio_poll_t talk(void *frame, const panio_ctx_t *ctx) {
  static const uint8_t command[] = {0xfd, 0xfc, 0xfb, 0xfa};
  static panio_ble_scan_result_t found[4];
  static panio_ble_err_t err;
  static uint8_t count, bytes[64];
  static uint16_t len;
  uint8_t *step = frame;
  switch ((*step)++) {
    case 0:
      panio_hal_ble_scan_async(3000, found, 4, &count, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 1:
      panio_hal_ble_connect_async(found[0].addr, found[0].addr_type, 5000, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 2:
      panio_hal_ble_gatt_read_async("180a", "2a24", bytes, sizeof bytes, &len, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 3:
      panio_hal_ble_gatt_write_async(RADAR, "fff2", command, sizeof command, *step & 1,
                                     ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 4:
      panio_hal_ble_gatt_subscribe_async(RADAR, "fff1", bytes, sizeof bytes, &len, 1000,
                                         ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    default:
      if (panio_hal_ble_central_is_connected()) panio_hal_ble_disconnect_central();
      return PANIO_POLL_READY;
  }
}
#endif

int main(void) {
  static const panio_ble_char_def_t chars[] = {
      {.service_uuid = "181a", .uuid = "2a6e", .props = PANIO_BLE_PROP_READ, .max_len = 4}};
  static uint8_t steps[2];
  panio_hal_init();
  panio_hal_ble_configure("panio", chars, 1);
  panio_rt_init(&rt);
  panio_rt_spawn(&rt, advertise, &steps[0]);
#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
  panio_rt_spawn(&rt, talk, &steps[1]);
#endif
  panio_rt_run(&rt);
}
`;

const BOARDS: readonly BoardId[] = [
  "esp32-s3",
  "esp32-c3",
  "esp32-c6",
  "esp32-c5",
  "picow",
  "pico2w",
];
const RUNTIME = path.join(import.meta.dir, "..", "..", "runtime");
const BTSTACK_CONFIG = path.join("hal-rp2", "btstack_config.h");
const CENTRAL_CONFIG = /#if defined\(PANIO_USE_BLE_CENTRAL\)[^]*?\n#endif\n(?=\n#endif)/u;
const CENTRAL_SYMBOLS = ["panio_hal_ble_scan_async", "panio_hal_ble_gatt_subscribe_async"];

const STRICT_FLAGS = ["-Wall", "-Wextra", "-Werror"];
const STRICT_FILES = /^(?:app|hal_(?:esp32|rp2)(?:_ble(?:_central)?)?)\.c$/u;

const workDir = await mkdtemp(path.join(tmpdir(), "panio-ble-central-"));
const defaults = defaultSearch();
const search = { ...defaults, cacheDir: workDir };
await linkBuildPackages(defaults.cacheDir, workDir);
const readiness = await doctor({ boards: BOARDS, search });
const picoSdk = readiness.sdks.find(({ id }) => id === "pico-sdk")?.installed?.root;
const readyBoards = readiness.boards.filter(({ ready }) => ready).map(({ board }) => board);
const peripheralBoards = readyBoards.filter((board) => board === "esp32-c6" || board === "picow");

const strictFiles = new Set<string>();
const spawn = Bun.spawn;

function spawnStrictly(command: string[], options: object) {
  const source = path.basename(command[command.indexOf("-c") + 1] ?? "");
  if (!STRICT_FILES.test(source)) return spawn(command, options);
  strictFiles.add(source);
  return spawn([...command, ...STRICT_FLAGS], options);
}

beforeEach(() => {
  strictFiles.clear();
  spyOn(Bun, "spawn").mockImplementation(spawnStrictly as typeof Bun.spawn);
});

afterEach(() => {
  spyOn(Bun, "spawn").mockRestore();
});

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

interface FirmwareBuild {
  readonly board: BoardId;
  readonly name: string;
  readonly features: BuildFeatures;
  readonly runtimeDir?: string;
}

async function build({ board, name, ...options }: FirmwareBuild) {
  const outDir = path.join(workDir, `${board}-${name}`);
  const appSource = path.join(outDir, "app.c");
  await Bun.write(appSource, APP);
  const { elfPath, flashBytes, sramBytes } = await buildFirmware({
    ...options,
    board,
    appSource,
    outDir,
    search,
  });
  console.log(`${board} ${name}: flash ${flashBytes} B, sram ${sramBytes} B`);
  const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
  const symbols = CENTRAL_SYMBOLS.filter((symbol) => elf.includes(symbol));
  return { flashBytes, sramBytes, symbols };
}

async function runtimeWithoutCentral(): Promise<string> {
  const runtimeDir = path.join(workDir, "runtime-without-central");
  await cp(RUNTIME, runtimeDir, { recursive: true });
  await rm(path.join(runtimeDir, "hal-esp32", "hal_esp32_ble_central.c"), { force: true });
  await rm(path.join(runtimeDir, "hal-rp2", "hal_rp2_ble_central.c"), { force: true });
  const config = await Bun.file(path.join(RUNTIME, BTSTACK_CONFIG)).text();
  expect(config).toMatch(CENTRAL_CONFIG);
  await Bun.write(path.join(runtimeDir, BTSTACK_CONFIG), config.replace(CENTRAL_CONFIG, ""));
  return runtimeDir;
}

test.skipIf(readyBoards.length === 0).each(readyBoards)(
  "%s links the central next to the peripheral without warnings",
  async (board) => {
    const { hal, flashBytes, sramBytes } = getBoard(board);
    const features = { ble: true, bleCentral: true };
    const firmware = await build({ board, name: "central", features });
    expect([...strictFiles].toSorted()).toEqual([
      "app.c",
      `hal_${hal}.c`,
      `hal_${hal}_ble.c`,
      `hal_${hal}_ble_central.c`,
    ]);
    expect(firmware.symbols).toEqual(CENTRAL_SYMBOLS);
    expect(firmware.flashBytes).toBeLessThan(flashBytes);
    expect(firmware.sramBytes).toBeLessThan(sramBytes);
  },
  120_000,
);

test.skipIf(peripheralBoards.length === 0).each(peripheralBoards)(
  "%s pays nothing for the central in a peripheral",
  async (board) => {
    const { hal } = getBoard(board);
    const features = { ble: true };
    const runtimeDir = await runtimeWithoutCentral();
    const peripheral = await build({ board, name: "peripheral", features });
    const reference = await build({ board, name: "reference", features, runtimeDir });
    expect(peripheral).toEqual({ ...reference, symbols: [] });
    expect([...strictFiles].toSorted()).toEqual(["app.c", `hal_${hal}.c`, `hal_${hal}_ble.c`]);
  },
  120_000,
);

/* ---- The HAL sources on a computer, each scenario in a new process ---- */

const FAKE_NIMBLE = `#pragma once
#include <limits.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

enum {
  BLE_HS_EALREADY = 2, BLE_HS_EMSGSIZE = 4, BLE_HS_ENOMEM = 6, BLE_HS_ENOTCONN = 7, BLE_HS_EAPP = 9,
  BLE_HS_EDONE = 14, BLE_HS_EBUSY = 15, BLE_HS_FOREVER = INT_MAX, BLE_HS_CONN_HANDLE_NONE = 0xffff,
  BLE_ERR_REM_USER_CONN_TERM = 0x13, BLE_ADDR_RANDOM_ID = 3,
  BLE_HS_ADV_TYPE_INCOMP_NAME = 8, BLE_HS_ADV_TYPE_COMP_NAME = 9
};
enum {
  BLE_GAP_EVENT_CONNECT = 0, BLE_GAP_EVENT_DISCONNECT = 1, BLE_GAP_EVENT_TERM_FAILURE = 6,
  BLE_GAP_EVENT_DISC = 7, BLE_GAP_EVENT_DISC_COMPLETE = 8, BLE_GAP_EVENT_NOTIFY_RX = 12,
  BLE_GAP_EVENT_REATTEMPT_COUNT = 31
};

struct os_mbuf { const uint8_t *bytes; uint16_t len; };
#define OS_MBUF_PKTLEN(value) ((value)->len)
int ble_hs_mbuf_to_flat(const struct os_mbuf *value, void *flat, uint16_t cap, uint16_t *out_len);

typedef struct { uint8_t len, bytes[16]; } ble_uuid_t;
typedef struct { ble_uuid_t u; } ble_uuid_any_t;
int ble_uuid_init_from_buf(ble_uuid_any_t *uuid, const void *buf, size_t len);
int ble_uuid_cmp(const ble_uuid_t *a, const ble_uuid_t *b);
uint16_t ble_uuid_u16(const ble_uuid_t *uuid);

typedef struct { uint8_t type, val[6]; } ble_addr_t;
struct ble_hs_adv_field { uint8_t length, type, value[]; };
int ble_hs_adv_find_field(uint8_t type, const uint8_t *data, uint8_t len,
                          const struct ble_hs_adv_field **out);
struct ble_gap_disc_desc { uint8_t length_data; const uint8_t *data; int8_t rssi; ble_addr_t addr; };
struct ble_gap_disc_params { uint8_t passive : 1, filter_duplicates : 1; };
struct ble_gap_event {
  uint8_t type;
  union {
    struct { int status; uint16_t conn_handle; } connect;
    struct { int status; uint16_t conn_handle; } term_failure;
    struct { int reason; } disc_complete;
    struct ble_gap_disc_desc disc;
    struct { struct os_mbuf *om; uint16_t attr_handle; } notify_rx;
  };
};
typedef int ble_gap_event_fn(struct ble_gap_event *event, void *context);
int ble_gap_disc(uint8_t own_type, int32_t duration, const struct ble_gap_disc_params *params,
                 ble_gap_event_fn *callback, void *context);
int ble_gap_connect(uint8_t own_type, const ble_addr_t *peer, int32_t duration, const void *params,
                    ble_gap_event_fn *callback, void *context);
int ble_gap_conn_active(void);
int ble_gap_conn_cancel(void);
int ble_gap_terminate(uint16_t link, uint8_t reason);

struct ble_gatt_error { uint16_t status; };
struct ble_gatt_attr { struct os_mbuf *om; };
struct ble_gatt_svc { uint16_t start_handle, end_handle; };
struct ble_gatt_chr { uint16_t val_handle; };
struct ble_gatt_dsc { uint16_t handle; ble_uuid_any_t uuid; };
typedef int ble_gatt_mtu_fn(uint16_t, const struct ble_gatt_error *, uint16_t, void *);
typedef int ble_gatt_attr_fn(uint16_t, const struct ble_gatt_error *, struct ble_gatt_attr *, void *);
typedef int ble_gatt_disc_svc_fn(uint16_t, const struct ble_gatt_error *,
                                 const struct ble_gatt_svc *, void *);
typedef int ble_gatt_chr_fn(uint16_t, const struct ble_gatt_error *, const struct ble_gatt_chr *,
                            void *);
typedef int ble_gatt_dsc_fn(uint16_t, const struct ble_gatt_error *, uint16_t,
                            const struct ble_gatt_dsc *, void *);
uint16_t ble_att_mtu(uint16_t link);
int ble_gattc_exchange_mtu(uint16_t link, ble_gatt_mtu_fn *callback, void *context);
int ble_gattc_read(uint16_t link, uint16_t handle, ble_gatt_attr_fn *callback, void *context);
int ble_gattc_write_flat(uint16_t link, uint16_t handle, const void *data, uint16_t len,
                         ble_gatt_attr_fn *callback, void *context);
int ble_gattc_write_no_rsp_flat(uint16_t link, uint16_t handle, const void *data, uint16_t len);
int ble_gattc_disc_svc_by_uuid(uint16_t link, const ble_uuid_t *uuid,
                               ble_gatt_disc_svc_fn *callback, void *context);
int ble_gattc_disc_chrs_by_uuid(uint16_t link, uint16_t start, uint16_t end, const ble_uuid_t *uuid,
                                ble_gatt_chr_fn *callback, void *context);
int ble_gattc_disc_all_dscs(uint16_t link, uint16_t start, uint16_t end, ble_gatt_dsc_fn *callback,
                            void *context);

struct ble_npl_event { void (*run)(struct ble_npl_event *); bool queued; };
struct ble_npl_eventq { int unused; };
void ble_npl_event_init(struct ble_npl_event *event, void (*run)(struct ble_npl_event *), void *arg);
void ble_npl_eventq_put(struct ble_npl_eventq *queue, struct ble_npl_event *event);
struct ble_npl_eventq *nimble_port_get_dflt_eventq(void);
int ble_hs_id_infer_auto(int privacy, uint8_t *out_type);
bool ble_hs_synced(void);
`;

const FAKE_IDF = {
  "driver/ledc.h": "typedef int ledc_mode_t, ledc_timer_t, ledc_channel_t;",
  "driver/rmt_tx.h": "typedef int esp_err_t, rmt_tx_channel_config_t, rmt_channel_handle_t;",
  "driver/spi_master.h": "typedef int spi_host_device_t;",
  "esp_err.h": "enum { ESP_OK };",
  "esp_timer.h": `#pragma once
typedef struct esp_timer *esp_timer_handle_t;
typedef struct { void (*callback)(void *); const char *name; } esp_timer_create_args_t;
int esp_timer_create(const esp_timer_create_args_t *args, esp_timer_handle_t *out);
int esp_timer_start_once(esp_timer_handle_t timer, uint64_t delay_us);
int esp_timer_start_periodic(esp_timer_handle_t timer, uint64_t period_us);
int esp_timer_stop(esp_timer_handle_t timer);
int64_t esp_timer_get_time(void);
`,
  "host/ble_att.h": '#include "fake_nimble.h"',
  "host/ble_gap.h": '#include "fake_nimble.h"',
  "host/ble_gatt.h": '#include "fake_nimble.h"',
  "host/ble_hs.h": '#include "fake_nimble.h"',
  "nimble/nimble_port.h": '#include "fake_nimble.h"',
  "fake_nimble.h": FAKE_NIMBLE,
};

const HARNESS_MAIN = `
int main(int argc, char **argv) {
  for (size_t i = 0; argc == 2 && i < sizeof scenarios / sizeof *scenarios; i++) {
    if (strcmp(scenarios[i].name, argv[1]) == 0) return scenarios[i].run(), 0;
  }
  return 1;
}
`;

/* The peripheral has one service, one characteristic with handle 3 and the value "0123456789". */
const ESP32_HARNESS = `#include <assert.h>
#include "hal_esp32_ble_central.c"

struct esp_timer { void (*callback)(void *); bool running; };
enum { LINK = 1, TASK = 3 };

static struct esp_timer timers[2];
static uint8_t timer_count;
static struct ble_npl_event *queued, *second;
static bool synced = true, connecting_gap, connected_meanwhile;
static bool host_failed;
static int host_starts, advertising_changes;
static int locks, wakes, attempts, cancels, terminations, scans, mtu = 256, terminate_status;
static void (*preempt)(void);
static uint8_t owner_before;
static bool began_locked;
static ble_gap_event_fn *on_link;
static ble_gatt_mtu_fn *mtu_done;
static panio_ble_err_t err;
static const uint8_t address[6];
static uint8_t buf[16];
static uint16_t len;

uint32_t panio_hal_irq_save(void) {
  if (preempt) {
    void (*run)(void) = preempt;
    preempt = NULL;
    run();
  }
  if (locks++ == 0) owner_before = procedure.owner;
  return 0;
}
void panio_hal_irq_restore(uint32_t state) {
  (void)state;
  assert(locks-- == 1);
  if (owner_before == 0 && procedure.owner != 0) began_locked = true;
}
void panio_esp32_push(uint8_t core, panio_isr_event_t event) {
  assert(core == 0 && locks == 0 && event.type == PANIO_EVENT_TASK_WAKE && event.id == TASK);
  wakes++;
}
bool panio_esp32_ble_start_host(void) {
  host_starts++;
  return !host_failed;
}
panio_err_t panio_hal_ble_start_adv_async(uint8_t task_id, panio_ble_err_t *out_err) {
  advertising_changes++;
  return (void)task_id, (void)out_err, PANIO_OK;
}
void panio_hal_ble_stop_adv(void) { advertising_changes++; }

int esp_timer_create(const esp_timer_create_args_t *args, esp_timer_handle_t *out) {
  *out = &timers[timer_count++];
  (*out)->callback = args->callback;
  return ESP_OK;
}
int esp_timer_start_once(esp_timer_handle_t timer, uint64_t delay) {
  return (void)delay, timer->running = true, ESP_OK;
}
int esp_timer_start_periodic(esp_timer_handle_t timer, uint64_t period) {
  return (void)period, timer->running = true, ESP_OK;
}
int esp_timer_stop(esp_timer_handle_t timer) { return timer->running = false, ESP_OK; }
int64_t esp_timer_get_time(void) { return 0; }

void ble_npl_event_init(struct ble_npl_event *event, void (*run)(struct ble_npl_event *), void *arg) {
  (void)arg;
  event->run = run;
}
void ble_npl_eventq_put(struct ble_npl_eventq *queue, struct ble_npl_event *event) {
  (void)queue;
  if (event == queued || event == second) return;
  if (!queued) queued = event;
  else {
    assert(!second);
    second = event;
  }
}
struct ble_npl_eventq *nimble_port_get_dflt_eventq(void) { return NULL; }
int ble_hs_id_infer_auto(int privacy, uint8_t *out) { return (void)privacy, *out = 0; }
bool ble_hs_synced(void) { return synced; }

/* Like the library, which documents BLE_HS_EMSGSIZE but cuts the value and returns 0. */
int ble_hs_mbuf_to_flat(const struct os_mbuf *value, void *flat, uint16_t cap, uint16_t *out_len) {
  *out_len = value->len < cap ? value->len : cap;
  memcpy(flat, value->bytes, *out_len);
  return 0;
}
int ble_uuid_init_from_buf(ble_uuid_any_t *uuid, const void *bytes, size_t size) {
  uuid->u.len = (uint8_t)size;
  memcpy(uuid->u.bytes, bytes, size);
  return 0;
}
int ble_uuid_cmp(const ble_uuid_t *a, const ble_uuid_t *b) {
  return a->len != b->len || memcmp(a->bytes, b->bytes, a->len);
}
uint16_t ble_uuid_u16(const ble_uuid_t *uuid) {
  return (uint16_t)(uuid->bytes[0] | uuid->bytes[1] << 8);
}
int ble_hs_adv_find_field(uint8_t type, const uint8_t *data, uint8_t size,
                          const struct ble_hs_adv_field **out) {
  return (void)type, (void)data, (void)size, (void)out, 1;
}

int ble_gap_disc(uint8_t own, int32_t duration, const struct ble_gap_disc_params *params,
                 ble_gap_event_fn *callback, void *context) {
  (void)own, (void)duration, (void)params, (void)callback, (void)context;
  return scans++, 0;
}
int ble_gap_connect(uint8_t own, const ble_addr_t *to, int32_t duration, const void *params,
                    ble_gap_event_fn *callback, void *context) {
  (void)own, (void)to, (void)duration, (void)params, (void)context;
  assert(!connecting_gap);
  connecting_gap = true;
  on_link = callback;
  return attempts++, 0;
}
int ble_gap_conn_active(void) { return connecting_gap; }
static void link_event(uint8_t type, int status);
int ble_gap_conn_cancel(void) {
  if (connected_meanwhile) link_event(BLE_GAP_EVENT_CONNECT, 0);
  if (!connecting_gap) return BLE_HS_EALREADY;
  return cancels++, 0;
}
int ble_gap_terminate(uint16_t link, uint8_t reason) {
  assert(link == LINK && reason == BLE_ERR_REM_USER_CONN_TERM);
  return terminations++, terminate_status;
}

uint16_t ble_att_mtu(uint16_t link) { return (void)link, (uint16_t)mtu; }
int ble_gattc_exchange_mtu(uint16_t link, ble_gatt_mtu_fn *callback, void *context) {
  return (void)link, (void)context, mtu_done = callback, 0;
}
static const struct ble_gatt_error found = {0}, done = {BLE_HS_EDONE};
int ble_gattc_disc_svc_by_uuid(uint16_t link, const ble_uuid_t *uuid,
                               ble_gatt_disc_svc_fn *callback, void *context) {
  static const struct ble_gatt_svc service = {1, 4};
  (void)uuid;
  callback(link, &found, &service, context);
  return callback(link, &done, NULL, context);
}
int ble_gattc_disc_chrs_by_uuid(uint16_t link, uint16_t start, uint16_t end, const ble_uuid_t *uuid,
                                ble_gatt_chr_fn *callback, void *context) {
  static const struct ble_gatt_chr characteristic = {3};
  (void)start, (void)end, (void)uuid;
  callback(link, &found, &characteristic, context);
  return callback(link, &done, NULL, context);
}
int ble_gattc_disc_all_dscs(uint16_t link, uint16_t start, uint16_t end, ble_gatt_dsc_fn *callback,
                            void *context) {
  static const struct ble_gatt_dsc cccd = {4, {{2, {0x02, 0x29}}}};
  (void)end;
  callback(link, &found, start, &cccd, context);
  return callback(link, &done, 0, NULL, context);
}
static struct os_mbuf value = {(const uint8_t *)"0123456789", 10};
int ble_gattc_read(uint16_t link, uint16_t handle, ble_gatt_attr_fn *callback, void *context) {
  struct ble_gatt_attr attribute = {&value};
  return (void)handle, callback(link, &found, &attribute, context);
}
int ble_gattc_write_flat(uint16_t link, uint16_t handle, const void *data, uint16_t size,
                         ble_gatt_attr_fn *callback, void *context) {
  return (void)handle, (void)data, (void)size, callback(link, &found, NULL, context);
}
int ble_gattc_write_no_rsp_flat(uint16_t link, uint16_t handle, const void *data, uint16_t size) {
  return (void)link, (void)handle, (void)data, (void)size, 0;
}

static void run_host(void) {
  while (queued) {
    struct ble_npl_event *event = queued;
    queued = second;
    second = NULL;
    event->run(event);
  }
}
static void link_event(uint8_t type, int status) {
  struct ble_gap_event event = {.type = type, .connect = {status, LINK}};
  if (type == BLE_GAP_EVENT_CONNECT) connecting_gap = false;
  on_link(&event, NULL);
}
static void begin_connect(void) {
  assert(panio_hal_ble_connect_async(address, 0, 1000, TASK, &err) == PANIO_OK);
}
static void expect_end(panio_ble_err_t expected) {
  assert(wakes == 1 && err == expected && procedure.owner == 0);
  wakes = 0;
}
static void establish(void) {
  link_event(BLE_GAP_EVENT_CONNECT, 0);
  mtu_done(LINK, &found, 256, NULL);
  expect_end(PANIO_BLE_OK);
  assert(panio_hal_ble_central_is_connected());
}
static void connect_first(void) {
  begin_connect();
  run_host();
  assert(attempts == 1);
  establish();
}
static void read_into(uint16_t cap) {
  assert(panio_hal_ble_gatt_read_async("180f", "2a19", buf, cap, &len, TASK, &err) == PANIO_OK);
  run_host();
}

static void a_procedure_begins_under_the_lock(void) {
  begin_connect();
  assert(began_locked);
}

static void a_cold_scan_leaves_advertising_alone(void) {
  uint8_t count;
  synced = false;
  assert(panio_hal_ble_scan_async(1000, NULL, 0, &count, TASK, &err) == PANIO_OK);
  assert(advertising_changes == 0 && host_starts == 1 && timers[0].running);
  synced = true;
  timers[0].callback(NULL);
  run_host();
  assert(scans == 1 && !timers[0].running && !wakes);
  struct ble_gap_event complete = {.type = BLE_GAP_EVENT_DISC_COMPLETE};
  on_scan_event(&complete, NULL);
  expect_end(PANIO_BLE_OK);
}

static void a_failed_host_wakes_the_caller(void) {
  synced = false;
  host_failed = true;
  begin_connect();
  expect_end(PANIO_BLE_INIT_FAILED);
  assert(!timers[0].running && !attempts && !advertising_changes);
}

static void a_long_value_overflows(void) {
  connect_first();
  read_into(10);
  expect_end(PANIO_BLE_OK);
  assert(len == 10);
  read_into(4);
  expect_end(PANIO_BLE_BUFFER_OVERFLOW);
  assert(len == 4 && memcmp(buf, "0123", 4) == 0);
  panio_hal_ble_gatt_subscribe_async("180f", "2a19", buf, 9, &len, 1000, TASK, &err);
  run_host();
  assert(wakes == 0);
  struct ble_gap_event notified = {.type = BLE_GAP_EVENT_NOTIFY_RX, .notify_rx = {&value, 3}};
  on_link(&notified, NULL);
  expect_end(PANIO_BLE_BUFFER_OVERFLOW);
}

static void a_connect_waits_for_the_closing_link(void) {
  connect_first();
  panio_hal_ble_disconnect_central();
  assert(!panio_hal_ble_central_is_connected());
  begin_connect();
  run_host();
  assert(attempts == 1 && wakes == 0);
  link_event(BLE_GAP_EVENT_DISCONNECT, 0);
  assert(attempts == 2);
  establish();
  begin_connect();
  link_event(BLE_GAP_EVENT_DISCONNECT, 0);
  assert(attempts == 2);
  run_host();
  assert(attempts == 3);
  establish();
}

static void cancel_waiting_connect(void) {
  connect_first();
  panio_hal_ble_disconnect_central();
  run_host();
  begin_connect();
  run_host();
  panio_hal_ble_disconnect_central();
  run_host();
  expect_end(PANIO_BLE_NOT_CONNECTED);
  link_event(BLE_GAP_EVENT_DISCONNECT, 0);
  run_host();
  assert(attempts == 1 && wakes == 0);
}

static void drop_old_link(void) { link_event(BLE_GAP_EVENT_DISCONNECT, 0); }

static void disconnect_during_retry(void) {
  connect_first();
  panio_hal_ble_disconnect_central();
  run_host();
  begin_connect();
  run_host();
  preempt = drop_old_link;
  panio_hal_ble_disconnect_central();
  if (preempt) {
    preempt = NULL;
    drop_old_link();
  }
  run_host();
  if (connecting_gap) {
    assert(cancels == 1 && wakes == 0);
    link_event(BLE_GAP_EVENT_CONNECT, BLE_HS_EAPP);
  }
  expect_end(PANIO_BLE_NOT_CONNECTED);
  begin_connect();
  run_host();
  establish();
}

static void cancelled_attempt_opens_late(void) {
  begin_connect();
  run_host();
  panio_hal_ble_disconnect_central();
  run_host();
  assert(cancels == 1 && wakes == 0);
  link_event(BLE_GAP_EVENT_CONNECT, 0);
  assert(terminations == 1 && !panio_hal_ble_central_is_connected());
  expect_end(PANIO_BLE_NOT_CONNECTED);
  begin_connect();
  run_host();
  drop_old_link();
  assert(attempts == 2);
  establish();
}

static void cancel_before_retry_event(void) {
  connect_first();
  panio_hal_ble_disconnect_central();
  begin_connect();
  run_host();
  panio_hal_ble_disconnect_central();
  link_event(BLE_GAP_EVENT_REATTEMPT_COUNT, 0);
  run_host();
  assert(attempts == 1);
  expect_end(PANIO_BLE_NOT_CONNECTED);
}

static void cancel_then_connect(void) {
  connect_first();
  panio_hal_ble_disconnect_central();
  run_host();
  begin_connect();
  run_host();
  panio_hal_ble_disconnect_central();
  run_host();
  expect_end(PANIO_BLE_NOT_CONNECTED);
  begin_connect();
  drop_old_link();
  assert(!connecting_gap);
  run_host();
  assert(attempts == 2 && wakes == 0);
  establish();
}

static void replace_connect(void) {
  panio_hal_ble_disconnect_central();
  panio_hal_ble_disconnect_central();
  assert(panio_hal_ble_connect_async(address, 0, 1000, TASK, &err) == PANIO_ERR_BUSY);
}

static void interrupt_mtu(void) {
  begin_connect();
  run_host();
  link_event(BLE_GAP_EVENT_CONNECT, 0);
  preempt = replace_connect;
  mtu_done(LINK, &found, 256, NULL);
  assert(!preempt);
  expect_end(PANIO_BLE_OK);
  run_host();
  begin_connect();
  run_host();
  drop_old_link();
  assert(attempts == 2);
  establish();
}

static void a_repeated_attempt_touches_only_its_connect(void) {
  uint8_t count;
  connect_first();
  link_event(BLE_GAP_EVENT_REATTEMPT_COUNT, 0);
  assert(queued == NULL && !panio_hal_ble_central_is_connected());
  connecting_gap = true;
  assert(panio_hal_ble_scan_async(1000, NULL, 0, &count, TASK, &err) == PANIO_OK);
  run_host();
  link_event(BLE_GAP_EVENT_CONNECT, BLE_HS_EAPP);
  link_event(BLE_GAP_EVENT_REATTEMPT_COUNT, 0);
  assert(queued == NULL && scans == 1 && wakes == 0);
  link_event(BLE_GAP_EVENT_CONNECT, 0);
  assert(terminations == 1 && wakes == 0 && !panio_hal_ble_central_is_connected());
  link_event(BLE_GAP_EVENT_DISCONNECT, 0);
  struct ble_gap_event complete = {.type = BLE_GAP_EVENT_DISC_COMPLETE};
  on_scan_event(&complete, NULL);
  expect_end(PANIO_BLE_OK);
  begin_connect();
  run_host();
  assert(attempts == 2);
  connecting_gap = false;
  link_event(BLE_GAP_EVENT_REATTEMPT_COUNT, 0);
  connecting_gap = true;
  run_host();
  assert(attempts == 2);
  establish();
}

static void a_failed_termination_keeps_the_link(void) {
  connect_first();
  panio_hal_ble_disconnect_central();
  run_host();
  assert(!panio_hal_ble_central_is_connected());
  link_event(BLE_GAP_EVENT_TERM_FAILURE, BLE_HS_EAPP);
  assert(panio_hal_ble_central_is_connected() && wakes == 0);
  panio_hal_ble_disconnect_central();
  run_host();
  assert(terminations == 2);
  begin_connect();
  run_host();
  link_event(BLE_GAP_EVENT_TERM_FAILURE, BLE_HS_EAPP);
  expect_end(PANIO_BLE_IO_ERROR);
  link_event(BLE_GAP_EVENT_DISCONNECT, 0);
  assert(attempts == 1 && wakes == 0);
}

static void a_disconnect_ends_a_connect_that_has_not_started(void) {
  synced = false;
  begin_connect();
  assert(timers[0].running);
  panio_hal_ble_disconnect_central();
  run_host();
  expect_end(PANIO_BLE_NOT_CONNECTED);
  assert(!timers[0].running);
  synced = true;
  begin_connect();
  panio_hal_ble_disconnect_central();
  run_host();
  expect_end(PANIO_BLE_NOT_CONNECTED);
  assert(attempts == 0);
  begin_connect();
  run_host();
  panio_hal_ble_disconnect_central();
  run_host();
  assert(attempts == 1 && cancels == 1 && wakes == 0);
  link_event(BLE_GAP_EVENT_CONNECT, BLE_HS_EAPP);
  expect_end(PANIO_BLE_NOT_CONNECTED);
}

static void a_disconnect_ends_a_link_that_just_opened(void) {
  static const struct ble_gatt_error lost = {BLE_HS_ENOTCONN};
  begin_connect();
  run_host();
  connected_meanwhile = true;
  panio_hal_ble_disconnect_central();
  run_host();
  assert(terminations == 1 && wakes == 0 && !panio_hal_ble_central_is_connected());
  mtu_done(LINK, &lost, 0, NULL);
  expect_end(PANIO_BLE_NOT_CONNECTED);
}

static void mtu_before_queued_disconnect(void) {
  begin_connect();
  run_host();
  link_event(BLE_GAP_EVENT_CONNECT, 0);
  panio_hal_ble_disconnect_central();
  mtu_done(LINK, &found, 256, NULL);
  expect_end(PANIO_BLE_NOT_CONNECTED);
  run_host();
  assert(terminations == 1 && wakes == 0);
}

static void a_late_mtu_reply_cannot_reopen_a_closing_link(void) {
  begin_connect();
  run_host();
  link_event(BLE_GAP_EVENT_CONNECT, 0);
  panio_hal_ble_disconnect_central();
  run_host();
  mtu_done(LINK, &found, 256, NULL);
  expect_end(PANIO_BLE_NOT_CONNECTED);
  assert(!panio_hal_ble_central_is_connected());
  link_event(BLE_GAP_EVENT_DISCONNECT, 0);
  assert(wakes == 0);
}

static void a_late_mtu_reply_cannot_complete_a_reconnect(void) {
  begin_connect();
  run_host();
  link_event(BLE_GAP_EVENT_CONNECT, 0);
  panio_hal_ble_disconnect_central();
  run_host();
  panio_hal_ble_disconnect_central();
  run_host();
  expect_end(PANIO_BLE_NOT_CONNECTED);
  begin_connect();
  mtu_done(LINK, &found, 256, NULL);
  assert(wakes == 0);
  run_host();
  link_event(BLE_GAP_EVENT_DISCONNECT, 0);
  assert(attempts == 2);
  establish();
}

static void a_repeated_attempt_forgets_the_waiting_connect(void) {
  connect_first();
  panio_hal_ble_disconnect_central();
  run_host();
  begin_connect();
  run_host();
  link_event(BLE_GAP_EVENT_REATTEMPT_COUNT, 0);
  panio_hal_ble_disconnect_central();
  run_host();
  expect_end(PANIO_BLE_NOT_CONNECTED);
  link_event(BLE_GAP_EVENT_CONNECT, 0);
  link_event(BLE_GAP_EVENT_DISCONNECT, 0);
  assert(attempts == 1 && wakes == 0);
}

static void a_missing_uuid_is_invalid(void) {
  connect_first();
  panio_hal_ble_gatt_read_async(NULL, "2a19", buf, 4, &len, TASK, &err);
  expect_end(PANIO_BLE_INVALID_UUID);
  panio_hal_ble_gatt_write_async("180f", NULL, buf, 4, true, TASK, &err);
  expect_end(PANIO_BLE_INVALID_UUID);
}

static void write_bytes(uint16_t size) {
  static const uint8_t data[300];
  assert(panio_hal_ble_gatt_write_async("180f", "2a19", data, size, true, TASK, &err) == PANIO_OK);
  run_host();
}
static void a_write_without_a_link_is_not_an_overflow(void) {
  connect_first();
  write_bytes(253);
  expect_end(PANIO_BLE_OK);
  write_bytes(254);
  expect_end(PANIO_BLE_BUFFER_OVERFLOW);
  mtu = 0;
  write_bytes(1);
  expect_end(PANIO_BLE_NOT_CONNECTED);
}

static const struct { const char *name; void (*run)(void); } scenarios[] = {
    {"a cold scan leaves advertising alone", a_cold_scan_leaves_advertising_alone},
    {"a failed host wakes the caller", a_failed_host_wakes_the_caller},
    {"a procedure begins under the lock", a_procedure_begins_under_the_lock},
    {"a long value overflows", a_long_value_overflows},
    {"a connect waits for the closing link", a_connect_waits_for_the_closing_link},
    {"disconnect cancels a reconnect waiting for the old link", cancel_waiting_connect},
    {"disconnect wins while the old link drops", disconnect_during_retry},
    {"a disconnect precedes the retry event", cancel_before_retry_event},
    {"a cancelled attempt opens late", cancelled_attempt_opens_late},
    {"a cancelled wait cannot start the next connect twice", cancel_then_connect},
    {"an interrupted MTU callback cannot complete a new connect", interrupt_mtu},
    {"a repeated attempt touches only its connect", a_repeated_attempt_touches_only_its_connect},
    {"a failed termination keeps the link", a_failed_termination_keeps_the_link},
    {"a disconnect ends a connect that has not started",
     a_disconnect_ends_a_connect_that_has_not_started},
    {"a disconnect ends a link that just opened", a_disconnect_ends_a_link_that_just_opened},
    {"an MTU reply cannot override a queued disconnect", mtu_before_queued_disconnect},
    {"a late MTU reply cannot reopen a closing link", a_late_mtu_reply_cannot_reopen_a_closing_link},
    {"a late MTU reply cannot complete a reconnect", a_late_mtu_reply_cannot_complete_a_reconnect},
    {"a repeated attempt forgets the waiting connect",
     a_repeated_attempt_forgets_the_waiting_connect},
    {"a missing UUID is invalid", a_missing_uuid_is_invalid},
    {"a write without a link is not an overflow", a_write_without_a_link_is_not_an_overflow},
};
${HARNESS_MAIN}`;

const FAKE_PICO = {
  "hardware/pio.h": "typedef unsigned int uint; typedef int pio_program_t; typedef void *PIO;",
  "pico/cyw43_arch.h": `#pragma once
void cyw43_thread_enter(void);
void cyw43_thread_exit(void);
unsigned get_core_num(void);
`,
};

/* Against the real BTstack headers. */
const RP2_HARNESS = `#include <assert.h>
#include "hal_rp2_ble_central.c"

enum { LINK = 1, TASK = 3 };

static HCI_STATE state = HCI_STATE_WORKING;
static int locks, wakes, attempts, cancels, writes;
static bool connecting_gap;
static uint8_t mtu_status;
static uint16_t mtu = 256;
static btstack_packet_handler_t on_event;
static btstack_context_callback_registration_t *deferred;
static panio_ble_err_t err;
static uint8_t buf[16];
static uint16_t len;

void cyw43_thread_enter(void) { locks++; }
void cyw43_thread_exit(void) { locks--; }
unsigned get_core_num(void) { return 0; }
bool panio_rp2_cyw43_init(void) { return true; }
bool panio_rt_isr_push(panio_isr_event_t event) {
  assert(event.type == PANIO_EVENT_TASK_WAKE && event.id == TASK);
  return ++wakes > 0;
}
panio_err_t panio_hal_ble_start_adv_async(uint8_t task_id, panio_ble_err_t *out_err) {
  return (void)task_id, (void)out_err, PANIO_OK;
}
void panio_hal_ble_stop_adv(void) {}

HCI_STATE hci_get_state(void) { return state; }
void hci_add_event_handler(btstack_packet_callback_registration_t *handler) {
  on_event = handler->callback;
}
void btstack_run_loop_set_timer(btstack_timer_source_t *timer, uint32_t ms) { (void)timer, (void)ms; }
void btstack_run_loop_set_timer_handler(btstack_timer_source_t *timer,
                                        void (*process)(btstack_timer_source_t *)) {
  (void)timer, (void)process;
}
void btstack_run_loop_add_timer(btstack_timer_source_t *timer) { (void)timer; }
int btstack_run_loop_remove_timer(btstack_timer_source_t *timer) { return (void)timer, 0; }
void btstack_run_loop_execute_on_main_thread(btstack_context_callback_registration_t *callback) {
  deferred = callback;
}

void gap_set_scan_parameters(uint8_t type, uint16_t interval, uint16_t window) {
  (void)type, (void)interval, (void)window;
}
void gap_start_scan(void) {}
void gap_stop_scan(void) {}
uint8_t gap_connect(const bd_addr_t address, bd_addr_type_t type) {
  (void)address, (void)type;
  assert(locks > 0);
  if (connecting_gap) return ERROR_CODE_COMMAND_DISALLOWED;
  connecting_gap = true;
  return attempts++, ERROR_CODE_SUCCESS;
}
uint8_t gap_connect_cancel(void) { return cancels++, ERROR_CODE_SUCCESS; }
uint8_t gap_disconnect(hci_con_handle_t link) {
  assert(link == LINK);
  return ERROR_CODE_SUCCESS;
}

void gatt_client_init(void) {}
uint8_t gatt_client_get_mtu(hci_con_handle_t link, uint16_t *out) {
  return (void)link, *out = mtu, mtu_status;
}
void gatt_client_listen_for_characteristic_value_updates(
    gatt_client_notification_t *notified, btstack_packet_handler_t callback, hci_con_handle_t link,
    gatt_client_characteristic_t *of) {
  (void)notified, (void)callback, (void)link, (void)of;
}
void gatt_client_stop_listening_for_characteristic_value_updates(gatt_client_notification_t *of) {
  (void)of;
}
void gatt_client_deserialize_service(const uint8_t *packet, int offset,
                                     gatt_client_service_t *out) {
  (void)packet, (void)offset, (void)out;
}
void gatt_client_deserialize_characteristic(const uint8_t *packet, int offset,
                                            gatt_client_characteristic_t *out) {
  (void)packet, (void)offset;
  out->value_handle = 3;
}
static uint8_t answer(btstack_packet_handler_t callback, uint8_t result) {
  uint8_t event[32] = {result}, complete[9] = {GATT_EVENT_QUERY_COMPLETE, 7};
  if (result != 0) callback(HCI_EVENT_PACKET, 0, event, sizeof event);
  callback(HCI_EVENT_PACKET, 0, complete, sizeof complete);
  return ERROR_CODE_SUCCESS;
}
uint8_t gatt_client_discover_primary_services_by_uuid16(btstack_packet_handler_t callback,
                                                        hci_con_handle_t link, uint16_t uuid) {
  assert(link == LINK && uuid == 0x180f);
  return answer(callback, GATT_EVENT_SERVICE_QUERY_RESULT);
}
uint8_t gatt_client_discover_primary_services_by_uuid128(btstack_packet_handler_t callback,
                                                         hci_con_handle_t link,
                                                         const uint8_t *uuid) {
  return (void)callback, (void)link, (void)uuid, GATT_CLIENT_BUSY;
}
uint8_t gatt_client_discover_characteristics_for_service_by_uuid16(
    btstack_packet_handler_t callback, hci_con_handle_t link, gatt_client_service_t *service,
    uint16_t uuid) {
  (void)link, (void)service;
  assert(uuid == 0x2a19);
  return answer(callback, GATT_EVENT_CHARACTERISTIC_QUERY_RESULT);
}
uint8_t gatt_client_discover_characteristics_for_service_by_uuid128(
    btstack_packet_handler_t callback, hci_con_handle_t link, gatt_client_service_t *service,
    const uint8_t *uuid) {
  return (void)callback, (void)link, (void)service, (void)uuid, GATT_CLIENT_BUSY;
}
uint8_t gatt_client_read_value_of_characteristic(btstack_packet_handler_t callback,
                                                 hci_con_handle_t link,
                                                 gatt_client_characteristic_t *of) {
  return (void)link, (void)of, answer(callback, 0);
}
uint8_t gatt_client_write_value_of_characteristic(btstack_packet_handler_t callback,
                                                  hci_con_handle_t link, uint16_t handle,
                                                  uint16_t size, uint8_t *data) {
  (void)link, (void)size, (void)data;
  assert(handle == 3);
  writes++;
  return answer(callback, 0);
}
uint8_t gatt_client_write_value_of_characteristic_without_response(hci_con_handle_t link,
                                                                   uint16_t handle, uint16_t size,
                                                                   uint8_t *data) {
  return (void)link, (void)handle, (void)size, (void)data, ERROR_CODE_SUCCESS;
}
uint8_t gatt_client_request_to_write_without_response(
    btstack_context_callback_registration_t *callback, hci_con_handle_t link) {
  return (void)callback, (void)link, ERROR_CODE_SUCCESS;
}
uint8_t gatt_client_write_client_characteristic_configuration(btstack_packet_handler_t callback,
                                                              hci_con_handle_t link,
                                                              gatt_client_characteristic_t *of,
                                                              uint16_t configuration) {
  return (void)link, (void)of, (void)configuration, answer(callback, 0);
}

static void emit(uint8_t *event, uint16_t size) {
  locks++;
  on_event(HCI_EVENT_PACKET, 0, event, size);
  locks--;
}
static void end_attempt(uint8_t status) {
  uint8_t event[36] = {HCI_EVENT_META_GAP, 34, GAP_SUBEVENT_LE_CONNECTION_COMPLETE, status, LINK};
  connecting_gap = false;
  emit(event, sizeof event);
}
static void end_link(uint8_t status) {
  uint8_t event[6] = {HCI_EVENT_DISCONNECTION_COMPLETE, 4, status, LINK};
  emit(event, sizeof event);
}
static void become_ready(void) {
  uint8_t event[3] = {BTSTACK_EVENT_STATE, 1, HCI_STATE_WORKING};
  state = HCI_STATE_WORKING;
  emit(event, sizeof event);
}
static void run_deferred(void) {
  btstack_context_callback_registration_t *callback = deferred;
  deferred = NULL;
  locks++;
  if (callback != NULL) callback->callback(callback->context);
  locks--;
}
static void begin_connect(void) {
  static const uint8_t address[6];
  assert(panio_hal_ble_connect_async(address, 0, 1000, TASK, &err) == PANIO_OK && locks == 0);
}
static void expect_end(panio_ble_err_t expected) {
  assert(wakes == 1 && err == expected && procedure.owner == 0);
  wakes = 0;
}
static void connect_first(void) {
  begin_connect();
  end_attempt(ERROR_CODE_SUCCESS);
  expect_end(PANIO_BLE_OK);
  assert(attempts == 1 && panio_hal_ble_central_is_connected());
}
static void write_bytes(uint16_t size) {
  static const uint8_t data[300];
  assert(panio_hal_ble_gatt_write_async("180f", "2a19", data, size, true, TASK, &err) == PANIO_OK);
}

static void cancel_waiting_connect(void) {
  connect_first();
  panio_hal_ble_disconnect_central();
  begin_connect();
  panio_hal_ble_disconnect_central();
  expect_end(PANIO_BLE_NOT_CONNECTED);
  end_link(ERROR_CODE_SUCCESS);
  run_deferred();
  assert(attempts == 1 && wakes == 0);
}

static void a_rejected_call_starts_no_procedure(void) {
  panio_ble_err_t rejected = PANIO_BLE_OK;
  connect_first();
  end_link(ERROR_CODE_SUCCESS);
  panio_hal_ble_gatt_read_async("180f", "2a19", buf, 4, &len, TASK, &rejected);
  assert(rejected == PANIO_BLE_NOT_CONNECTED && wakes == 1 && procedure.out_err == &err);
  run_deferred();
  assert(attempts == 1 && wakes == 1);
}

static void a_missing_uuid_is_invalid(void) {
  connect_first();
  panio_hal_ble_gatt_read_async(NULL, "2a19", buf, 4, &len, TASK, &err);
  expect_end(PANIO_BLE_INVALID_UUID);
  panio_hal_ble_gatt_write_async("180f", NULL, buf, 4, true, TASK, &err);
  expect_end(PANIO_BLE_INVALID_UUID);
}

static void a_failed_termination_keeps_the_link(void) {
  connect_first();
  panio_hal_ble_disconnect_central();
  assert(!panio_hal_ble_central_is_connected());
  end_link(ERROR_CODE_COMMAND_DISALLOWED);
  assert(panio_hal_ble_central_is_connected() && deferred == NULL);
  panio_hal_ble_disconnect_central();
  begin_connect();
  assert(attempts == 1 && wakes == 0);
  end_link(ERROR_CODE_COMMAND_DISALLOWED);
  expect_end(PANIO_BLE_IO_ERROR);
  assert(panio_hal_ble_central_is_connected());
}

static void a_disconnect_ends_a_connect_that_has_not_started(void) {
  state = HCI_STATE_INITIALIZING;
  begin_connect();
  panio_hal_ble_disconnect_central();
  expect_end(PANIO_BLE_NOT_CONNECTED);
  become_ready();
  assert(attempts == 0);
  begin_connect();
  panio_hal_ble_disconnect_central();
  assert(cancels == 1 && wakes == 0);
  end_attempt(ERROR_CODE_UNKNOWN_CONNECTION_IDENTIFIER);
  expect_end(PANIO_BLE_NOT_CONNECTED);
}

static void a_connect_waits_for_the_closing_link(void) {
  connect_first();
  panio_hal_ble_disconnect_central();
  begin_connect();
  end_link(ERROR_CODE_SUCCESS);
  assert(attempts == 1);
  run_deferred();
  assert(attempts == 2);
  end_attempt(ERROR_CODE_SUCCESS);
  expect_end(PANIO_BLE_OK);
  panio_hal_ble_disconnect_central();
  begin_connect();
  end_link(ERROR_CODE_SUCCESS);
  panio_hal_ble_disconnect_central();
  expect_end(PANIO_BLE_NOT_CONNECTED);
  begin_connect();
  run_deferred();
  assert(attempts == 3 && wakes == 0);
  end_attempt(ERROR_CODE_SUCCESS);
  expect_end(PANIO_BLE_OK);
}

static void a_write_without_a_link_is_not_an_overflow(void) {
  connect_first();
  write_bytes(253);
  expect_end(PANIO_BLE_OK);
  write_bytes(254);
  expect_end(PANIO_BLE_BUFFER_OVERFLOW);
  mtu = 23, mtu_status = GATT_CLIENT_IN_WRONG_STATE;
  write_bytes(20);
  expect_end(PANIO_BLE_OK);
  mtu = 0, mtu_status = ERROR_CODE_UNKNOWN_CONNECTION_IDENTIFIER;
  write_bytes(1);
  expect_end(PANIO_BLE_NOT_CONNECTED);
  mtu_status = ERROR_CODE_MEMORY_CAPACITY_EXCEEDED;
  write_bytes(1);
  expect_end(PANIO_BLE_BUSY);
  assert(writes == 2);
}

static const struct { const char *name; void (*run)(void); } scenarios[] = {
    {"a rejected call starts no procedure", a_rejected_call_starts_no_procedure},
    {"disconnect cancels a reconnect waiting for the old link", cancel_waiting_connect},
    {"a missing UUID is invalid", a_missing_uuid_is_invalid},
    {"a failed termination keeps the link", a_failed_termination_keeps_the_link},
    {"a disconnect ends a connect that has not started",
     a_disconnect_ends_a_connect_that_has_not_started},
    {"a connect waits for the closing link", a_connect_waits_for_the_closing_link},
    {"a write without a link is not an overflow", a_write_without_a_link_is_not_an_overflow},
};
${HARNESS_MAIN}`;

const SANITIZERS = ["-fsanitize=address,undefined", "-fno-sanitize-recover=all"];

interface HostHarness {
  readonly hal: "hal-esp32" | "hal-rp2";
  readonly files: Readonly<Record<string, string>>;
  readonly flags: readonly string[];
  readonly sources?: readonly string[];
}

async function compileHarness({ hal, files, flags, sources = [] }: HostHarness): Promise<string> {
  const dir = path.join(workDir, `host-${hal}`);
  for (const [file, text] of Object.entries(files)) await Bun.write(path.join(dir, file), text);
  const binary = path.join(dir, "harness");
  const includes = [dir, path.join(RUNTIME, hal), path.join(RUNTIME, "include")];
  const { exitCode, stderr } = Bun.spawnSync([
    "cc",
    ...["-std=gnu11", "-O1", "-g", ...SANITIZERS],
    ...["-DPANIO_USE_BLE=1", "-DPANIO_USE_BLE_CENTRAL=1", ...flags],
    ...includes.map((include) => `-I${include}`),
    ...[path.join(dir, "harness.c"), ...sources, "-o", binary],
  ]);
  expect(stderr.toString()).toBe("");
  expect(exitCode).toBe(0);
  return binary;
}

function runScenario(binary: string, name: string): void {
  const { exitCode, stderr } = Bun.spawnSync([binary, name]);
  expect(stderr.toString()).toBe("");
  expect(exitCode).toBe(0);
}

const COMMON_SCENARIOS = [
  "a connect waits for the closing link",
  "disconnect cancels a reconnect waiting for the old link",
  "a failed termination keeps the link",
  "a disconnect ends a connect that has not started",
  "a missing UUID is invalid",
  "a write without a link is not an overflow",
];

describe("the ESP32 central on a computer", () => {
  let binary = "";
  beforeAll(async () => {
    const files = { ...FAKE_IDF, "harness.c": ESP32_HARNESS };
    const flags = ["-DCONFIG_BT_NIMBLE_ENABLED=1"];
    binary = await compileHarness({ hal: "hal-esp32", files, flags });
  }, 60_000);

  test.each([
    ...COMMON_SCENARIOS,
    "a cold scan leaves advertising alone",
    "a failed host wakes the caller",
    "a procedure begins under the lock",
    "a long value overflows",
    "a disconnect ends a link that just opened",
    "an MTU reply cannot override a queued disconnect",
    "a late MTU reply cannot reopen a closing link",
    "a late MTU reply cannot complete a reconnect",
    "disconnect wins while the old link drops",
    "a disconnect precedes the retry event",
    "a cancelled attempt opens late",
    "a cancelled wait cannot start the next connect twice",
    "an interrupted MTU callback cannot complete a new connect",
    "a repeated attempt touches only its connect",
    "a repeated attempt forgets the waiting connect",
  ])("%s", (name) => {
    runScenario(binary, name);
  });
});

describe.skipIf(picoSdk === undefined)("the RP2 central on a computer", () => {
  let binary = "";
  beforeAll(async () => {
    const btstack = path.join(picoSdk ?? "", "lib", "btstack", "src");
    const files = { ...FAKE_PICO, "harness.c": RP2_HARNESS };
    const flags = ["-DPANIO_BOARD_CYW43=1", "-DENABLE_BLE=1", `-isystem${btstack}`];
    const sources = ["btstack_util.c", "ad_parser.c"].map((name) => path.join(btstack, name));
    binary = await compileHarness({ hal: "hal-rp2", files, flags, sources });
  }, 60_000);

  test.each([...COMMON_SCENARIOS, "a rejected call starts no procedure"])("%s", (name) => {
    runScenario(binary, name);
  });
});
