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
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type BoardId, getBoard } from "#boards";
import {
  type BuildFeatures,
  type FirmwareSize,
  buildFirmware,
  defaultSearch,
  doctor,
} from "#builder";

import { linkBuildPackages } from "../link-panio.ts";

const APP = `#include "panio_rt.h"

_Static_assert(sizeof(panio_rt_t) == 924, "executor size");
static panio_rt_t rt;

#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
#if PANIO_USE_HTTP || PANIO_USE_WS
#error UDP pulled in the server
#endif
static panio_poll_t radio_task(void *frame, const panio_ctx_t *ctx) {
  static panio_wifi_err_t wifi_err;
  static panio_udp_err_t err;
  static uint8_t storage[4 * 512], rx[512];
  static uint16_t port, len;
  static char ip[16];
  uint8_t *step = frame;
  switch ((*step)++) {
    case 0:
      panio_hal_wifi_set_power_save(false);
      panio_hal_wifi_connect_async("ssid", "password", ctx->task_id, &wifi_err);
      return PANIO_POLL_PENDING;
    case 1:
      if (panio_hal_udp_bind(0, 0, storage, 512, 4, &port) != PANIO_OK) return PANIO_POLL_READY;
      panio_hal_udp_send_async(0, "255.255.255.255", panio_hal_udp_port(0),
                               (const uint8_t *)"ping", 4, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 2:
      panio_hal_udp_recv_async(0, rx, sizeof rx, 5000, &len, ip, &port, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    default:
      if (panio_hal_udp_is_open(0)) panio_hal_udp_close(0);
      panio_hal_wifi_set_power_save(true);
      return PANIO_POLL_READY;
  }
}
#elif defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
static panio_poll_t radio_task(void *frame, const panio_ctx_t *ctx) {
  static const uint8_t page[] = "HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok";
  static panio_wifi_err_t wifi_err;
  static panio_tcp_err_t err;
  static uint8_t rx[512];
  static uint16_t len;
  uint8_t *step = frame;
  switch ((*step)++) {
    case 0:
      panio_hal_wifi_start_ap_async("panio", "password", 0, ctx->task_id, &wifi_err);
      return PANIO_POLL_PENDING;
    case 1:
      panio_hal_uart_log(panio_hal_wifi_ap_ip());
      panio_hal_tcp_listen(80, 4);
      panio_hal_tcp_accept_async(0, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 2:
      panio_hal_tcp_recv_async(0, rx, sizeof rx, 5000, &len, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    case 3:
      panio_hal_tcp_send_async(0, page, sizeof page - 1, PANIO_TCP_SEND_STATIC, ctx->task_id, &err);
      return PANIO_POLL_PENDING;
    default:
      if (panio_hal_tcp_is_open(0)) panio_hal_tcp_close(0);
      if (panio_hal_tcp_port() != 0) panio_hal_tcp_stop();
      if (panio_hal_wifi_is_ap_active()) panio_hal_wifi_stop_ap();
      return PANIO_POLL_READY;
  }
}
#elif defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
static panio_poll_t radio_task(void *frame, const panio_ctx_t *ctx) {
  static panio_wifi_err_t err;
  uint8_t *step = frame;
  if ((*step)++ == 0) {
    panio_hal_wifi_connect_async("ssid", "password", ctx->task_id, &err);
    return PANIO_POLL_PENDING;
  }
  if (panio_hal_wifi_is_connected()) panio_hal_uart_log(panio_hal_wifi_ip());
  panio_hal_wifi_disconnect();
  return PANIO_POLL_READY;
}
#else
static panio_poll_t radio_task(void *frame, const panio_ctx_t *ctx) {
  (void)frame, (void)ctx;
  return PANIO_POLL_READY;
}
#endif

int main(void) {
  static uint8_t step;
  panio_hal_init();
  panio_rt_init(&rt);
  panio_rt_spawn(&rt, radio_task, &step);
  panio_rt_run(&rt);
}
`;

const MODES = {
  wired: {},
  wifi: { wifi: true },
  udp: { udp: true },
  http: { wifi: true, http: true },
  ws: { wifi: true, http: true, ws: true },
} satisfies Record<string, BuildFeatures>;

type Mode = keyof typeof MODES;
type Bytes = readonly [flash: number, sram: number];

/**
 * Sizes of `APP` before the HALs had an access point and a TCP server, or as first measured on LX6.
 * The M5StickC and the Picos include what they do at boot for deep sleep, and all wired apps the checks
 * for `when` and `until`.
 */
const BASELINE: Partial<Record<BoardId, Readonly<Record<"wired" | "wifi", Bytes>>>> = {
  "esp32-c3": { wired: [185_952, 56_902], wifi: [832_258, 90_308] },
  "esp32-c6": { wired: [161_512, 56_832], wifi: [850_316, 116_802] },
  "esp32-s3": { wired: [201_515, 74_931], wifi: [761_587, 110_995] },
  "esp32-c5": { wired: [192_442, 60_316], wifi: [884_422, 121_958] },
  esp32: { wired: [188_691, 71_595], wifi: [787_039, 117_023] },
  "m5stickc-plus2": { wired: [194_803, 71_643], wifi: [793_143, 117_055] },
  picow: { wired: [20_412, 7684], wifi: [300_880, 42_044] },
  pico2w: { wired: [20_168, 7240], wifi: [298_056, 41_216] },
};

/** What the fixes in the HALs may add to `BASELINE`. */
const MAX_FLASH_GROWTH = { wired: 0, wifi: 512 };

const SERVER_SYMBOLS = ["panio_hal_tcp_", "panio_hal_wifi_start_ap_async", "panio_dhcp_start"];

const STRICT_FLAGS = ["-Wall", "-Wextra", "-Werror"];
const STRICT_FILES = /^(?:panio_net_lwip|panio_udp_lwip|panio_dhcp|hal_\w+_wifi)\.c$/u;

const workDir = await mkdtemp(path.join(tmpdir(), "panio-http-mcu-"));
const defaults = defaultSearch();
const search = { ...defaults, cacheDir: workDir };
await linkBuildPackages(defaults.cacheDir, workDir);
const boards = Object.keys(BASELINE) as BoardId[];
const readiness = await doctor({ boards, search });
const readyBoards = readiness.boards.filter(({ ready }) => ready).map(({ board }) => board);

const strictFiles = new Set<string>();
const spawn = Bun.spawn;

/** Every build compiles the network HAL with the real flags plus the strict ones. */
function spawnStrictly(command: string[], options: object) {
  const source = path.basename(command[command.indexOf("-c") + 1] ?? "");
  const isStrict = STRICT_FILES.test(source);
  if (isStrict) strictFiles.add(source);
  return spawn(isStrict || source === "app.c" ? [...command, ...STRICT_FLAGS] : command, options);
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

interface Firmware extends FirmwareSize {
  readonly serverSymbols: readonly string[];
  readonly udp: boolean;
  readonly http: boolean;
}

async function build(board: BoardId, mode: Mode): Promise<Firmware> {
  const outDir = path.join(workDir, `${board}-${mode}`);
  const appSource = path.join(outDir, "app.c");
  await Bun.write(appSource, APP);
  const features = MODES[mode];
  const { elfPath, ...size } = await buildFirmware({ board, appSource, outDir, features, search });
  console.log(`${board} ${mode}: flash ${size.flashBytes} B, sram ${size.sramBytes} B`);
  const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
  return {
    ...size,
    serverSymbols: SERVER_SYMBOLS.filter((symbol) => elf.includes(symbol)),
    udp: elf.includes("panio_hal_udp_bind"),
    http: elf.includes("panio_http_"),
  };
}

test.skipIf(readyBoards.length === 0).each(readyBoards)(
  "%s links UDP without HTTP or TCP server symbols",
  async (board) => {
    const firmware = await build(board, "udp");
    expect(firmware).toMatchObject({ udp: true, http: false, serverSymbols: [] });
    expect(strictFiles.has("panio_udp_lwip.c")).toBe(true);
    expect(strictFiles.has("panio_net_lwip.c")).toBe(false);
  },
  120_000,
);

test.skipIf(readyBoards.length === 0).each(readyBoards)(
  "%s pays for the access point and the TCP server only when it serves",
  async (board) => {
    const { hal, flashBytes, sramBytes } = getBoard(board);
    for (const mode of ["wired", "wifi"] as const) {
      const firmware = await build(board, mode);
      const [flash, sram] = BASELINE[board]?.[mode] ?? [0, 0];
      expect(firmware.serverSymbols).toEqual([]);
      expect(firmware.udp).toBe(false);
      expect(firmware.flashBytes).toBeLessThanOrEqual(flash + MAX_FLASH_GROWTH[mode]);
      expect(firmware.sramBytes).toBe(sram);
    }
    for (const mode of ["http", "ws"] as const) {
      const firmware = await build(board, mode);
      expect(firmware.serverSymbols).toEqual(
        hal === "rp2" ? SERVER_SYMBOLS : SERVER_SYMBOLS.slice(0, 2),
      );
      expect(firmware.flashBytes).toBeLessThan(flashBytes);
      expect(firmware.sramBytes).toBeLessThan(sramBytes);
    }
    expect([...strictFiles].toSorted()).toEqual([
      `hal_${hal}_wifi.c`,
      ...(hal === "rp2" ? ["panio_dhcp.c"] : []),
      "panio_net_lwip.c",
    ]);
  },
  120_000,
);

/* ---- The network code on a computer, over the lwIP of the Pico SDK ---- */

const RUNTIME = path.join(import.meta.dir, "..", "..", "runtime");

const MOCK_UDP = `#include <assert.h>
#include <string.h>
#include "mock_hal.h"

_Static_assert(sizeof(panio_rt_t) == 1568, "host executor size");

static panio_poll_t echo(void *frame, const panio_ctx_t *ctx) {
  static uint8_t storage[8], data[4];
  static uint16_t len, port;
  static char ip[16];
  static panio_udp_err_t err;
  uint8_t *step = frame;
  switch ((*step)++) {
    case 0:
      assert(panio_hal_udp_bind(0, 0, storage, 4, 2, &port) == PANIO_OK);
      assert(panio_hal_udp_recv_async(0, data, 4, 10, &len, ip, &port, ctx->task_id, &err) == PANIO_OK);
      return PANIO_POLL_PENDING;
    case 1:
      assert(err == PANIO_UDP_OK && len == 4 && !strcmp(ip, "192.168.4.7"));
      assert(panio_hal_udp_send_async(0, ip, port, data, len, ctx->task_id, &err) == PANIO_OK);
      return PANIO_POLL_PENDING;
    case 2:
      assert(err == PANIO_UDP_OK);
      assert(panio_hal_udp_recv_async(0, data, 4, 3, &len, ip, &port, ctx->task_id, &err) == PANIO_OK);
      return PANIO_POLL_PENDING;
    case 3:
      assert(err == PANIO_UDP_TIMEOUT && len == 0 && mock.now_ms == 5);
      assert(mock.udp[0].tx_port == 123 && !memcmp(mock.udp[0].tx.bytes, "ping", 4));
      port = panio_hal_udp_port(0);
      assert(panio_hal_udp_send_async(0, "127.0.0.1", port, NULL, 0, ctx->task_id, &err) == PANIO_OK);
      return PANIO_POLL_PENDING;
    case 4:
      assert(err == PANIO_UDP_OK && mock.udp[0].tx.len == 0);
      assert(panio_hal_udp_recv_async(0, NULL, 0, 0, &len, ip, &port, ctx->task_id, &err) == PANIO_OK);
      return PANIO_POLL_PENDING;
    default:
      assert(err == PANIO_UDP_OK && len == 0 && port == panio_hal_udp_port(0));
      panio_hal_udp_close(0);
      return PANIO_POLL_READY;
  }
}

int main(void) {
  static panio_rt_t rt;
  uint8_t step = 0;
  mock_reset(0);
  panio_rt_init(&rt);
  assert(mock.wifi.power_save);
  panio_hal_wifi_set_power_save(false);
  assert(!mock.wifi.power_save);
  mock_wifi_link(true);
  panio_rt_spawn(&rt, echo, &step);
  mock_run_for(&rt, 2);
  mock_udp_feed(0, "192.168.4.7", 123, "ping", 4);
  mock_run_for(&rt, 10);
  assert(step == 6 && !panio_hal_udp_is_open(0));
}
`;

test("the executor wakes a mock UDP echo task on data, send and timeout", async () => {
  const app = path.join(workDir, "echo.c");
  const binary = path.join(workDir, "echo");
  const mocks = path.join(import.meta.dir, "..", "runtime");
  await Bun.write(app, MOCK_UDP);
  await run([
    "cc",
    "-std=c11",
    "-Os",
    ...STRICT_FLAGS,
    "-DPANIO_USE_WIFI=1",
    "-DPANIO_USE_UDP=1",
    `-I${RUNTIME}/include`,
    `-I${RUNTIME}/rt`,
    `-I${mocks}`,
    app,
    path.join(RUNTIME, "rt", "panio_rt.c"),
    path.join(mocks, "mock_hal.c"),
    "-o",
    binary,
  ]);
  await run([binary]);
});

/** Stands in for the port of the Pico SDK. The larger window lets a client exceed MAX_RECEIVED. */
const HOST_HEADERS = {
  "arch/cc.h": `#define LWIP_DONT_PROVIDE_BYTEORDER_FUNCTIONS
#define LWIP_RAND() 1
`,
  "lwipopts.h": `#include "${RUNTIME}/hal-rp2/lwipopts.h"
#undef MEM_ALIGNMENT
#undef TCP_WND
#define MEM_ALIGNMENT 8
#define TCP_WND (4 * TCP_MSS)
#define SYS_LIGHTWEIGHT_PROT 0
#define LWIP_HAVE_LOOPIF 1
#define LWIP_NETIF_LOOPBACK 1
`,
  "pico/cyw43_arch.h": `#include <stdint.h>
typedef int async_context_t;
typedef struct worker { void (*do_work)(async_context_t *, struct worker *); } async_at_time_worker_t;
#define get_core_num() 0
extern uint64_t host_now, host_deadline;
extern async_at_time_worker_t *host_timer;
#define time_us_64() host_now
#define cyw43_arch_lwip_begin() ((void)0)
#define cyw43_arch_lwip_end() ((void)0)
#define cyw43_arch_async_context() NULL
#define from_us_since_boot(us) (us)
#define async_context_remove_at_time_worker(context, worker) ((void)(context), (void)(worker))
#define async_context_add_at_time_worker_at(context, worker, at) (host_timer = (worker), host_deadline = (at))
`,
};

const HOST_APP = `#include <assert.h>
#include <string.h>

#include "lwip/init.h"
#include "lwip/netif.h"
#include "lwip/priv/tcp_priv.h"
#include "lwip/udp.h"
#include "panio_dhcp.h"
#include "pico/cyw43_arch.h"

uint64_t host_now, host_deadline;
async_at_time_worker_t *host_timer;
static unsigned wakes[4];

bool panio_rp2_cyw43_init(void) { return true; }
bool panio_rt_isr_push(panio_isr_event_t event) {
  assert(event.type == PANIO_EVENT_TASK_WAKE && event.id < 4);
  wakes[event.id]++;
  return true;
}
uint32_t panio_hal_now_ms(void) { return 0; }
u32_t sys_now(void) { return 0; }

/* Prints what follows the IP and UDP headers. */
static err_t print_reply(struct netif *netif, struct pbuf *packet, const ip4_addr_t *to) {
  (void)netif, (void)to;
  for (uint16_t i = 28; i < packet->tot_len; i++) printf("%02x", pbuf_get_at(packet, i));
  return ERR_OK;
}

static err_t set_up(struct netif *netif) {
  netif->output = print_reply;
  netif->mtu = 1500;
  netif->flags = NETIF_FLAG_BROADCAST | NETIF_FLAG_LINK_UP | NETIF_FLAG_UP;
  return ERR_OK;
}

static void ask(const char *hex) {
  uint16_t len = (uint16_t)(strlen(hex) / 2);
  struct pbuf *packet = pbuf_alloc(PBUF_RAW, len, PBUF_RAM);
  for (uint16_t i = 0; i < len; i++) {
    unsigned byte;
    sscanf(hex + 2 * i, "%2x", &byte);
    pbuf_put_at(packet, i, (uint8_t)byte);
  }
  udp_pcbs->recv(udp_pcbs->recv_arg, udp_pcbs, packet, IP_ADDR_ANY, 68);
  putchar('.');
}

static void add_interface(struct netif *netif) {
  ip4_addr_t address, mask;
  IP4_ADDR(&address, 192, 168, 4, 1);
  IP4_ADDR(&mask, 255, 255, 255, 0);
  assert(netif_add(netif, &address, &mask, &address, NULL, set_up, ip_input));
}

static void serve_dhcp(int count, char **requests) {
  static struct netif netif;
  add_interface(&netif);
  assert(panio_dhcp_start(&netif) && panio_dhcp_start(&netif));
  for (int i = 0; i < count; i++) ask(requests[i]);
  panio_dhcp_stop();
  assert(udp_pcbs == NULL);
}

static err_t print_response(void *context, struct tcp_pcb *pcb, struct pbuf *packet, err_t err) {
  (void)context, (void)pcb, (void)err;
  if (packet == NULL) printf("closed");
  for (uint16_t i = 0; packet != NULL && i < packet->tot_len; i++)
    putchar(pbuf_get_at(packet, i));
  if (packet != NULL) pbuf_free(packet);
  return ERR_OK;
}

static void print_error(void *context, err_t err) { (void)context, printf("error %d", err); }

static void exchange(void) {
  for (int i = 0; i < 20; i++) {
    netif_poll_all();
    tcp_tmr();
  }
}

static void upload(struct tcp_pcb *client, uint16_t len) {
  static const uint8_t body[2 * TCP_MSS];
  assert(tcp_write(client, body, len, 0) == ERR_OK && tcp_output(client) == ERR_OK);
  exchange();
}

static struct tcp_pcb *connect_client(void) {
  panio_tcp_err_t accepted = PANIO_TCP_IO_ERROR;
  ip_addr_t loopback = IPADDR4_INIT_BYTES(127, 0, 0, 1);
  struct tcp_pcb *client = tcp_new();
  assert(panio_hal_tcp_listen(80, 1) == PANIO_OK);
  assert(panio_hal_tcp_accept_async(0, 0, &accepted) == PANIO_OK);
  tcp_connect(client, &loopback, 80, NULL);
  exchange();
  assert(accepted == PANIO_TCP_OK);
  return client;
}

/* The client uploads more than the server holds for a task, which answers without reading it. */
static void answer_unread(void) {
  static const uint8_t response[] = "too large, ";
  panio_tcp_err_t sent;
  struct tcp_pcb *client = connect_client();
  tcp_recv(client, print_response);
  tcp_err(client, print_error);
  upload(client, 2 * TCP_MSS);
  upload(client, TCP_MSS);
  assert(panio_hal_tcp_send_async(0, response, sizeof response - 1, 0, 0, &sent) == PANIO_OK);
  panio_hal_tcp_close(0);
  exchange();
}

static err_t refuse_data(void *arg, struct tcp_pcb *pcb, struct pbuf *packet, err_t err) {
  (void)arg, (void)pcb, (void)packet, (void)err;
  return ERR_MEM;
}

static void advance_to(uint64_t us) {
  host_now = us;
  if (host_timer != NULL && host_deadline <= us) {
    async_at_time_worker_t *due = host_timer;
    host_timer = NULL;
    due->do_work(NULL, due);
  }
}

static void stalled_send(void) {
  static const uint8_t body[8 * TCP_MSS];
  panio_tcp_err_t sent = PANIO_TCP_IO_ERROR, received = PANIO_TCP_IO_ERROR;
  uint16_t len;
  uint8_t byte;
  struct tcp_pcb *client = connect_client();
  tcp_recv(client, refuse_data);
  assert(panio_hal_tcp_send_async(0, body, sizeof body, 0, 0, &sent) == PANIO_OK);
  assert(panio_hal_tcp_recv_async(0, &byte, 1, 5000, &len, 1, &received) == PANIO_OK);
  advance_to(5000000);
  assert(received == PANIO_TCP_TIMEOUT && len == 0);
  exchange(); /* Acknowledgements allow another partial write before the window closes. */
  advance_to(10000000);
  assert(sent == PANIO_TCP_IO_ERROR);
  exchange();
  advance_to(15000000);
  assert(sent == PANIO_TCP_TIMEOUT && panio_hal_tcp_is_open(0));
  panio_hal_tcp_close(0);
}

static void pick_port(void) {
  assert(panio_hal_tcp_port() == 0);
  assert(panio_hal_tcp_listen(0, 1) == PANIO_OK && panio_hal_tcp_port() != 0);
  panio_hal_tcp_stop();
  assert(panio_hal_tcp_port() == 0);
}

typedef struct {
  uint8_t bytes[4];
  uint16_t len, port;
  char ip[16];
  panio_udp_err_t err;
} datagram_t;

static void read_udp(uint8_t slot, datagram_t *d, uint32_t timeout) {
  d->err = PANIO_UDP_IO_ERROR;
  assert(panio_hal_udp_recv_async(slot, d->bytes, sizeof d->bytes, timeout,
                                  &d->len, d->ip, &d->port, slot, &d->err) == PANIO_OK);
}

static void write_udp(const char *ip, uint16_t port, const char *data, panio_udp_err_t expected) {
  panio_udp_err_t err = PANIO_UDP_IO_ERROR;
  unsigned before = wakes[2];
  uint16_t len = data ? strlen(data) : 0;
  assert(panio_hal_udp_send_async(0, ip, port, (const uint8_t *)data, len,
                                  2, &err) == PANIO_OK);
  assert(err == expected && wakes[2] == before + 1);
  netif_poll_all();
}

static void udp_loopback(void) {
  uint8_t storage[2][8];
  uint16_t source, port;
  datagram_t d;
  assert(panio_hal_udp_bind(0, 0, storage[0], 8, 1, &source) == PANIO_OK && source);
  assert(panio_hal_udp_bind(1, 0, storage[1], 3, 2, &port) == PANIO_OK && source != port);
  assert(panio_hal_udp_port(1) == port && panio_hal_udp_is_open(1));
  write_udp("127.1", port, "x", PANIO_UDP_INVALID_ADDR);
  write_udp("127.0.0.1", port, "abcd", PANIO_UDP_OK);
  write_udp("127.0.0.1", port, "ef", PANIO_UDP_OK);
  for (int i = 0; i < 50; i++) write_udp("127.0.0.1", port, "drop", PANIO_UDP_OK);
  read_udp(1, &d, 0);
  assert(d.err == PANIO_UDP_BUFFER_OVERFLOW && d.len == 3 && !memcmp(d.bytes, "abc", 3));
  read_udp(1, &d, 0);
  assert(d.err == PANIO_UDP_OK && d.len == 2 && !memcmp(d.bytes, "ef", 2));
  assert(!strcmp(d.ip, "127.0.0.1") && d.port == source);
  read_udp(1, &d, 0);
  assert(d.err == PANIO_UDP_TIMEOUT && d.len == 0 && wakes[1] == 3);
  assert(panio_hal_udp_recv_async(1, NULL, 0, PANIO_UDP_NO_TIMEOUT,
                                  &d.len, d.ip, &d.port, 1, &d.err) == PANIO_OK);
  write_udp("127.0.0.1", port, NULL, PANIO_UDP_OK);
  assert(wakes[1] == 4 && d.err == PANIO_UDP_OK && d.len == 0);
  panio_hal_udp_close(0);
  panio_hal_udp_close(1);
  assert(!udp_pcbs && !panio_hal_udp_port(1));
}

static err_t loop_broadcast(struct netif *netif, struct pbuf *packet, const ip4_addr_t *to) {
  (void)to;
  return netif_loop_output(netif, packet);
}

static void udp_broadcast(void) {
  static struct netif netif;
  add_interface(&netif);
  netif.output = loop_broadcast;
  uint8_t storage[2];
  uint16_t port;
  assert(panio_hal_udp_bind(0, 8000, storage, 1, 1, &port) == PANIO_OK);
  assert(panio_hal_udp_bind(1, 8000, storage + 1, 1, 1, &port) == PANIO_OK);
  write_udp("192.168.4.255", port, "x", PANIO_UDP_OK);
  for (uint8_t i = 0; i < 2; i++) {
    datagram_t d;
    read_udp(i, &d, 0);
    assert(d.err == PANIO_UDP_OK && d.len == 1 && d.bytes[0] == 'x');
    panio_hal_udp_close(i);
  }
}

static void udp_deadlines(void) {
  uint8_t storage[4];
  datagram_t d[4];
  uint16_t port;
  for (int i = 0; i < 4; i++) {
    assert(panio_hal_udp_bind(i, 0, storage + i, 1, 1, &port) == PANIO_OK);
    read_udp(i, &d[i], i == 3 ? PANIO_UDP_NO_TIMEOUT : 30 - i * 10);
  }
  advance_to(10000);
  assert(wakes[2] == 1 && d[2].err == PANIO_UDP_TIMEOUT && !wakes[1] && !wakes[0]);
  panio_hal_udp_close(1);
  assert(wakes[1] == 1 && d[1].err == PANIO_UDP_CLOSED);
  advance_to(20000);
  advance_to(30000);
  assert(wakes[0] == 1 && d[0].err == PANIO_UDP_TIMEOUT && wakes[1] == 1 && !wakes[3]);
  assert(!host_timer);
  panio_hal_udp_close(3);
  assert(wakes[3] == 1 && d[3].err == PANIO_UDP_CLOSED);
}

static void udp_arguments(void) {
  uint8_t byte = 0;
  datagram_t d;
  assert(panio_hal_udp_bind(4, 0, &byte, 1, 1, &d.port) == PANIO_ERR_INVALID);
  assert(panio_hal_udp_bind(0, 0, NULL, 1, 1, &d.port) == PANIO_ERR_INVALID);
  assert(panio_hal_udp_bind(0, 0, &byte, 1, 9, &d.port) == PANIO_ERR_INVALID);
  assert(panio_hal_udp_bind(0, 0, &byte, 1, 1, NULL) == PANIO_ERR_INVALID);
  assert(panio_hal_udp_send_async(0, NULL, 1, &byte, 1, 0, &d.err) == PANIO_ERR_INVALID);
  assert(panio_hal_udp_send_async(0, "127.0.0.1", 1, NULL, 1, 0, &d.err) == PANIO_ERR_INVALID);
  assert(panio_hal_udp_recv_async(0, NULL, 1, 0, &d.len, d.ip, &d.port, 0, &d.err)
         == PANIO_ERR_INVALID);
  assert(panio_hal_udp_recv_async(0, &byte, 1, 0, &d.len, NULL, &d.port, 0, &d.err)
         == PANIO_ERR_INVALID);
  read_udp(0, &d, 0);
  assert(wakes[0] == 1 && d.err == PANIO_UDP_CLOSED);
}

static void reject_arguments(void) {
  uint8_t byte = 0;
  uint16_t len;
  panio_tcp_err_t err;
  assert(panio_hal_tcp_listen(80, 1) == PANIO_OK);
  assert(panio_hal_tcp_accept_async(0, 0, NULL) == PANIO_ERR_INVALID);
  assert(panio_hal_tcp_recv_async(0, &byte, 1, 0, &len, 0, NULL) == PANIO_ERR_INVALID);
  assert(panio_hal_tcp_recv_async(0, &byte, 1, 0, NULL, 0, &err) == PANIO_ERR_INVALID);
  assert(panio_hal_tcp_recv_async(0, NULL, 1, 0, &len, 0, &err) == PANIO_ERR_INVALID);
  assert(panio_hal_tcp_send_async(0, &byte, 1, 0, 0, NULL) == PANIO_ERR_INVALID);
  assert(panio_hal_tcp_send_async(0, NULL, 1, 0, 0, &err) == PANIO_ERR_INVALID);
  assert(panio_hal_tcp_send_async(0, &byte, 0, 0, 0, &err) == PANIO_ERR_INVALID);
}

int main(int argc, char **argv) {
  lwip_init();
  if (strcmp(argv[1], "dhcp") == 0) serve_dhcp(argc - 2, argv + 2);
  if (strcmp(argv[1], "unread") == 0) answer_unread();
  if (strcmp(argv[1], "stall") == 0) stalled_send();
  if (strcmp(argv[1], "port") == 0) pick_port();
  if (strcmp(argv[1], "arguments") == 0) reject_arguments();
  if (strcmp(argv[1], "udp") == 0) udp_loopback();
  if (strcmp(argv[1], "broadcast") == 0) udp_broadcast();
  if (strcmp(argv[1], "timers") == 0) udp_deadlines();
  if (strcmp(argv[1], "invalid") == 0) udp_arguments();
}
`;

const HOST_FLAGS = [
  "-DPANIO_USE_UDP=1",
  ...["-std=c11", "-O1", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"],
  ...["-DPANIO_USE_WIFI=1", "-DPANIO_USE_HTTP=1", "-DPANIO_BOARD_CYW43=1", "-DPANIO_CORES=1"],
];

const MAC = [2, 0, 0, 0, 0, 7];
const XID = [1, 2, 3, 4];
const ADDRESS = [192, 168, 4, 2];
const OTHER_ADDRESS = [10, 0, 0, 9];
const NO_ADDRESS = [0, 0, 0, 0];
const DISCOVER = [53, 1, 1];
const REQUEST = [53, 1, 3];

/** Bytes by offset. */
type DhcpFields = Readonly<Record<number, readonly number[]>>;

const DHCP_FIELDS: DhcpFields = {
  0: [1, 1, 6, 3],
  4: [...XID, 0, 9, 0x80, 0],
  12: ADDRESS,
  20: OTHER_ADDRESS,
  24: OTHER_ADDRESS,
  28: MAC,
  236: [0x63, 0x82, 0x53, 0x63],
};

function dhcpMessage(options: readonly number[], fields: DhcpFields = {}): Buffer {
  const message = Buffer.alloc(240 + options.length);
  for (const [offset, bytes] of Object.entries({ ...DHCP_FIELDS, ...fields })) {
    message.set(bytes, Number(offset));
  }
  message.set(options, 240);
  return message;
}

const MALFORMED: Readonly<Record<string, Buffer>> = {
  empty: Buffer.alloc(0),
  "without a cookie": dhcpMessage(DISCOVER).subarray(0, 236),
  "wrong cookie": dhcpMessage(DISCOVER, { 236: [0, 0, 0, 0] }),
  "reply instead of request": dhcpMessage(DISCOVER, { 0: [2, 1, 6, 0] }),
  "other address length": dhcpMessage(DISCOVER, { 0: [1, 1, 16, 0] }),
  "without a type": dhcpMessage([]),
  "type cut off": dhcpMessage([53, 1]),
  "type too long": dhcpMessage([53, 2, 0, 1, 255]),
  "server cut off": dhcpMessage([...DISCOVER, 54, 4, 192, 168]),
  "server too short": dhcpMessage([...DISCOVER, 54, 3, 192, 168, 4, 255]),
  "unknown option cut off": dhcpMessage([...DISCOVER, 12, 9, 97]),
};

const lwipRoot = readiness.sdks.find(({ id }) => id === "pico-sdk")?.installed?.root;
const hostDir = path.join(workDir, "host");
const hostApp = path.join(hostDir, "app");

async function run(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ exitCode, log: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, log: "" });
  return stdout;
}

async function buildHostApp(lwip: string): Promise<void> {
  const files = Object.entries({ ...HOST_HEADERS, "app.c": HOST_APP });
  await Promise.all(files.map(async ([name, text]) => Bun.write(path.join(hostDir, name), text)));
  const sources = new Bun.Glob("core/**/*.c").scan({ cwd: lwip, absolute: true });
  await run([
    "cc",
    ...HOST_FLAGS,
    ...[hostDir, ...["include", "net", "hal-rp2"].map((name) => path.join(RUNTIME, name))].map(
      (directory) => `-I${directory}`,
    ),
    `-I${path.join(lwip, "include")}`,
    path.join(hostDir, "app.c"),
    path.join(RUNTIME, "net", "panio_dhcp.c"),
    path.join(RUNTIME, "net", "panio_net_lwip.c"),
    path.join(RUNTIME, "net", "panio_udp_lwip.c"),
    ...(await Array.fromAsync(sources)),
    path.join(lwip, "netif", "ethernet.c"),
    "-o",
    hostApp,
  ]);
}

/** The reply to each message, empty without one. The app ends each with a dot. */
async function askDhcp(messages: readonly Buffer[]): Promise<Buffer[]> {
  const output = await run([
    hostApp,
    "dhcp",
    ...messages.map((message) => message.toString("hex")),
  ]);
  return output
    .split(".")
    .slice(0, -1)
    .map((line) => Buffer.from(line, "hex"));
}

describe.skipIf(lwipRoot === undefined)("over lwIP", () => {
  beforeAll(async () => buildHostApp(path.join(lwipRoot ?? "", "lib", "lwip", "src")), 60_000);

  test("DHCP replies carry only the fields that RFC 2131 lets a server set", async () => {
    const replies = await askDhcp([
      dhcpMessage(DISCOVER),
      dhcpMessage(REQUEST),
      dhcpMessage([...REQUEST, 50, 4, ...OTHER_ADDRESS]),
    ]);
    const head = [2, 1, 6, 0, ...XID, 0, 0, 0x80, 0];
    const tail = [...NO_ADDRESS, ...NO_ADDRESS, ...MAC];
    expect(replies.map((reply) => [...reply.subarray(0, 34)])).toEqual([
      [...head, ...NO_ADDRESS, ...ADDRESS, ...tail],
      [...head, ...ADDRESS, ...ADDRESS, ...tail],
      [...head, ...NO_ADDRESS, ...NO_ADDRESS, ...tail],
    ]);
    const [OFFER, ACK, NAK] = [2, 5, 6];
    expect(replies.map((reply) => reply[242])).toEqual([OFFER, ACK, NAK]);
  });

  test("malformed DHCP messages get no reply", async () => {
    const replies = await askDhcp(Object.values(MALFORMED));
    const answered = Object.keys(MALFORMED).filter((_, index) => replies[index]?.length !== 0);
    expect(answered).toEqual([]);
  });

  test("a response survives a request body that nobody read", async () => {
    expect(await run([hostApp, "unread"])).toBe("too large, closed");
  });

  test("a stalled send times out ten seconds after its last progress, independently of receive", async () => {
    await run([hostApp, "stall"]);
  });

  test("port 0 listens on a free port, which is reported until the server stops", async () => {
    await run([hostApp, "port"]);
  });

  test("TCP operations reject missing results, buffers and data", async () => {
    await run([hostApp, "arguments"]);
  });

  test("UDP loopback preserves packet boundaries and frees dropped packets", async () => {
    await run([hostApp, "udp"]);
  });

  test("UDP broadcasts reach both sockets sharing a port", async () => {
    await run([hostApp, "broadcast"]);
  });

  test("UDP receive deadlines and close wake only the waiting task", async () => {
    await run([hostApp, "timers"]);
  });

  test("UDP rejects bad arguments and reports closed slots", async () => {
    await run([hostApp, "invalid"]);
  });
});
