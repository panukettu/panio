import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { doctor } from "#builder";

const root = join(import.meta.dir, "../..");
const flags = [
  "-std=c11",
  "-Os",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-Wpedantic",
  "-Iruntime/include",
  "-Iruntime/rt",
  "-Ipackages/compiler/src/drivers",
];
const i2c = await Bun.file(join(root, "packages/compiler/src/drivers/i2c.c")).text();
const harness = String.raw`
#include <assert.h>
#include <string.h>
#include "panio_rt.h"
enum {
  PANIO_SYM_nack = 1,
  PANIO_SYM_timeout,
  PANIO_SYM_arbitration_lost,
  PANIO_SYM_bus_error,
  PANIO_SYM_invalid,
  PANIO_SYM_failed,
  PANIO_SYM_not_supported,
  PANIO_SYM_rejected,
  PANIO_SYM_wrong_chip_id,
  PANIO_SYM_framing
};
${i2c.split("/* @snippet panio_i2c_word */")[0]}
#define TRANSFER panio_err_t err; uint8_t step, retries
#define RESULT(type) struct { bool ok; uint8_t error; type value; }
typedef struct { bool ok; uint8_t error; } status_t;

typedef struct { uint8_t bus, address; bool busy; } panio_ap33772s_t;
typedef struct {
  uint16_t voltageMv, currentMa;
  uint8_t tempC;
  bool ready, newPdo;
} ap33772s_status_t;
typedef struct {
  TRANSFER;
  uint8_t polls, pdo_index, current_index;
  uint16_t voltage_mv;
  uint8_t tx[3], rx[26];
  status_t result;
  RESULT(ap33772s_status_t) status;
  RESULT(uint8_t) count;
} panio_ap33772s_op_t;

typedef struct { uint8_t index; uint16_t voltageMv, currentMa; } fixed_pdo_t;
typedef struct { fixed_pdo_t *data; uint16_t length, capacity; uint8_t flags, watch; } pdos_t;
typedef struct { pdos_t pdos; uint8_t bus, address, message_id; bool busy; } panio_fusb302_t;
typedef struct {
  TRANSFER;
  uint8_t polls, index, cc1, type, objects, expected;
  uint16_t max_current_ma;
  uint8_t tx[16], rx[32];
  status_t result;
  RESULT(int32_t) cc;
  RESULT(pdos_t *) capabilities;
} panio_fusb302_op_t;

typedef struct { uint8_t bus, address, int_pin, chip; bool busy; } panio_ip236x_t;
typedef struct {
  TRANSFER;
  uint8_t tx, rx[10];
  struct {
    bool ok;
    uint8_t error;
    struct {
      uint16_t batteryMv, busMv, batteryMa, busMa;
      bool charging, discharging, fastCharge;
    } value;
  } result;
} panio_ip236x_op_t;

typedef struct { uint8_t bus, address; bool busy; } panio_sw2303_t;
typedef struct {
  TRANSFER;
  uint8_t tx, rx[4];
  struct {
    bool ok;
    uint8_t error;
    struct { uint16_t busMv, busMa; uint8_t protocol; bool online; } value;
  } result;
} panio_sw2303_op_t;

#include "ap33772s.c"
#include "fusb302.c"
#include "chargers.c"

static const panio_ctx_t ctx = {.task_id = 5};
static uint8_t address, reg[256], fifo[80], cursor, length, cc1, cc2;
static uint8_t last[32], last_len, busy, polls, ready_delay, pin_writes, pin_reads;
static const uint8_t ip_regs[] = {0x31, 0x32, 0x50, 0x51, 0x52, 0x53, 0x6e, 0x6f, 0x70, 0x71};
static uint8_t ip_reads, repeat_frames;
static uint32_t elapsed;
static bool high, release_pin;
static panio_err_t fault;

void panio_rt_sleep_ms(panio_rt_t *rt, uint8_t id, uint32_t ms) {
  (void)rt;
  assert(id == 5 && ms > 0);
  elapsed += ms;
}
void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  assert(pin == 7 && pull == PANIO_GPIO_PULL_NONE);
  release_pin = mode == PANIO_GPIO_INPUT;
}
void panio_hal_gpio_write(uint8_t pin, bool level) {
  assert(pin == 7 && !release_pin);
  pin_writes++;
  high = level;
}
bool panio_hal_gpio_read(uint8_t pin) {
  assert(pin == 7 && release_pin);
  pin_reads++;
  return high;
}
panio_err_t panio_hal_i2c_write_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t n,
                                      uint8_t task, panio_err_t *error) {
  assert(bus == 0 && addr == address && task == 5 && n >= 2 && n <= sizeof last);
  memcpy(last, tx, n);
  last_len = (uint8_t)n;
  reg[tx[0]] = tx[1];
  if (addr == 0x22 && tx[0] == 7 && tx[1] == 4) cursor = length;
  *error = fault;
  return PANIO_OK;
}
static void phy_read(uint8_t r, uint8_t *rx, uint16_t count) {
  if (r == 0x43) {
    assert(cursor + count <= length);
    memcpy(rx, fifo + cursor, count);
    cursor += count;
  } else if (r == 0x41) {
    if (cursor == length && repeat_frames) {
      repeat_frames--;
      cursor = 0;
    }
    rx[0] = cursor == length ? 0x20 : 0;
  } else if (r == 0x40) {
    rx[0] |= (reg[2] & 4) ? cc1 : cc2;
  }
}

static void ap_read(uint8_t r, uint8_t *rx, uint16_t count) {
  if (r == 0x11) {
    assert(count == 2);
    rx[1] = 1;
  }
  if (r == 0x12 || r == 0x13) assert(count == 1);
  if (r == 1 && ready_delay) {
    ready_delay--;
    rx[0] = 4;
  }
  if (r == 0x33) {
    assert(!ready_delay && (reg[1] & 2));
    if (polls++ < 2) rx[0] = 0xf8;
  }
}

panio_err_t panio_hal_i2c_write_read_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t n,
                                           uint8_t *rx, uint16_t count, uint8_t task,
                                           panio_err_t *error) {
  assert(bus == 0 && addr == address && task == 5 && n == 1 && count > 0 && count <= 32);
  if (busy) {
    busy--;
    return PANIO_ERR_BUSY;
  }
  *error = fault;
  uint8_t r = tx[0];
  assert(r + count <= sizeof reg);
  memcpy(rx, reg + r, count);
  if (addr == 0x75) {
    assert(count == 1 && r == ip_regs[ip_reads % sizeof ip_regs]);
    ip_reads++;
  }
  if (addr == 0x3c) assert(count == 1);
  if (addr == 0x22) phy_read(r, rx, count);
  if (addr == 0x52) ap_read(r, rx, count);
  return PANIO_OK;
}

#define RUN(fn)                                                                                    \
  do {                                                                                             \
    unsigned limit = 4096;                                                                         \
    while (panio_##fn(&dev, &op, &ctx) == PANIO_POLL_PENDING) assert(--limit);                     \
  } while (0)

#define CONTEND(chip, fn)                                                                          \
  do {                                                                                             \
    panio_##chip##_op_t owner = {0};                                                               \
    assert(panio_##fn(&dev, &owner, &ctx) == PANIO_POLL_PENDING);                                  \
    uint32_t start = elapsed;                                                                      \
    for (unsigned i = 0; i < 1200; i++) {                                                          \
      assert(panio_##fn(&dev, &op, &ctx) == PANIO_POLL_PENDING);                                   \
      assert(elapsed == start + i + 1);                                                            \
    }                                                                                              \
    unsigned limit = 100;                                                                          \
    while (panio_##fn(&dev, &owner, &ctx) == PANIO_POLL_PENDING) assert(--limit);                  \
    assert(owner.result.ok);                                                                       \
    RUN(fn);                                                                                       \
    assert(op.result.ok);                                                                          \
  } while (0)

static void ap_test(void) {
  address = 0x52;
  panio_ap33772s_t dev = {.address = 0x52};
  panio_ap33772s_op_t op = {0};
  reg[1] = 6;
  reg[0x11] = 94;
  reg[0x12] = 100;
  reg[0x13] = 38;
  busy = 2;
  RUN(ap33772s_read_status);
  assert(op.result.ok && op.status.value.voltageMv == 28000 &&
         op.status.value.currentMa == 2400);
  assert(op.status.value.ready && op.status.value.newPdo &&
         op.status.value.tempC == 38);
  reg[0x21] = 0x80;
  reg[0x39] = 0xc0;
  op = (panio_ap33772s_op_t){0};
  CONTEND(ap33772s, ap33772s_read_pdo_count);
  assert(op.result.ok && op.count.value == 2);
}

static void ap_requests(void) {
  address = 0x52;
  panio_ap33772s_t dev = {.address = 0x52};
  panio_ap33772s_op_t op = {.pdo_index = 2, .current_index = 7};
  reg[1] = 2;
  ready_delay = 3;
  reg[0x33] = 0xf9;
  RUN(ap33772s_request_fixed);
  assert(op.result.ok && polls == 3 && last_len == 3 && last[0] == 0x31 && !last[1] &&
         last[2] == 0x27);
  op = (panio_ap33772s_op_t){.pdo_index = 3, .current_index = 15, .voltage_mv = 8400};
  RUN(ap33772s_request_pps);
  assert(op.result.ok && last[1] == 84 && last[2] == 0x3f);
  op = (panio_ap33772s_op_t){.pdo_index = 14};
  RUN(ap33772s_request_fixed);
  assert(!op.result.ok && op.result.error == PANIO_SYM_invalid);
  op = (panio_ap33772s_op_t){.pdo_index = 1};
  reg[0x33] = 0xfb;
  RUN(ap33772s_request_fixed);
  assert(op.result.error == PANIO_SYM_not_supported);
  op = (panio_ap33772s_op_t){.pdo_index = 1};
  reg[0x33] = 4;
  RUN(ap33772s_request_fixed);
  assert(op.result.error == PANIO_SYM_failed);
  op = (panio_ap33772s_op_t){.pdo_index = 1};
  ready_delay = 120;
  RUN(ap33772s_request_fixed);
  assert(op.result.error == PANIO_SYM_timeout);
}

static void receive(const uint8_t *data, uint8_t len) {
  memcpy(fifo, data, len);
  length = len;
  cursor = 0;
}

static fixed_pdo_t pdos[7];

static void phy_test(void) {
  address = 0x22;
  panio_fusb302_t dev = {.address = 0x22, .pdos = {.data = pdos, .capacity = 7}};
  panio_fusb302_op_t op = {0};
  reg[1] = 0x89;
  RUN(fusb302_init);
  assert(!op.result.ok && op.result.error == PANIO_SYM_wrong_chip_id);
  reg[1] = 0x9f;
  op = (panio_fusb302_op_t){0};
  CONTEND(fusb302, fusb302_init);
  assert(op.result.ok && reg[12] == 1 && reg[11] == 15 && (reg[3] & 4) && (reg[9] & 1));
  cc1 = 1;
  cc2 = 3;
  length = 1;
  op = (panio_fusb302_op_t){0};
  RUN(fusb302_detect_cc);
  assert(op.result.ok && op.cc.value == 2 && reg[2] == 0x0b && (reg[3] & 7) == 6);
  assert(cursor == length && reg[7] == 4);
}

static void phy_negotiate(void) {
  address = 0x22;
  panio_fusb302_t dev = {.address = 0x22, .pdos = {.data = pdos, .capacity = 7}};
  panio_fusb302_op_t op = {0};
  reg[0x40] = 0x10;
  elapsed = 0;
  const uint8_t caps[] = {0xe0, 0x61, 0x01, 0, 0,    0,    0,    0xe0, 0x61, 0x31, 0x2c, 0x91, 1,
                          0,    0,    0,    0, 0xc0, 0xc8, 0xd0, 2,    0,    1,    2,    3,    4};
  receive(caps, sizeof caps);
  RUN(fusb302_read_capabilities);
  assert(op.result.ok && op.capabilities.value->length == 2 && cursor == length && !elapsed);
  assert(op.capabilities.value->data[0].voltageMv == 5000 &&
         op.capabilities.value->data[0].currentMa == 3000);
  assert(op.capabilities.value->data[1].index == 3 &&
         op.capabilities.value->data[1].voltageMv == 9000);
  const uint8_t accept[] = {0xe0, 0x61, 1, 1, 2, 3, 4, 0xe0, 0x63, 1, 1, 2, 3, 4,
                            0xe0, 0x66, 3, 1, 2, 3, 4};
  receive(accept, sizeof accept);
  op = (panio_fusb302_op_t){.index = 3, .max_current_ma = 1500};
  RUN(fusb302_request_pdo);
  const uint8_t request[] = {0x43, 0x12, 0x12, 0x12, 0x13, 0x86, 0x42, 0x10,
                             0x96, 0x58, 0x02, 0x30, 0xff, 0x14, 0xfe, 0xa1};
  assert(op.result.ok && cursor == length && !elapsed && last_len == sizeof request &&
         !memcmp(last, request, sizeof request));
  receive(accept + 7, 7);
  op = (panio_fusb302_op_t){.index = 1, .max_current_ma = 500};
  RUN(fusb302_request_pdo);
  assert(!op.result.ok && op.result.error == PANIO_SYM_timeout);
}

static void phy_frames(void) {
  address = 0x22;
  reg[0x40] = 0x10;
  panio_fusb302_t dev = {.address = 0x22, .pdos = {.data = pdos, .capacity = 7}};
  panio_fusb302_op_t op = {0};
  uint8_t caps[35] = {0xe0, 0x61, 0x71};
  for (unsigned i = 3; i < 31; i += 4) {
    caps[i] = 0x2c;
    caps[i + 1] = 0x91;
    caps[i + 2] = 1;
  }
  receive(caps, sizeof caps);
  RUN(fusb302_read_capabilities);
  assert(op.result.ok && op.capabilities.value->length == 7 && cursor == 35);
  assert(op.capabilities.value->data[6].currentMa == 3000);
  reg[7] = 0;
  reg[0x40] = 0;
  receive(caps, sizeof caps);
  op = (panio_fusb302_op_t){0};
  RUN(fusb302_read_capabilities);
  assert(!op.result.ok && op.result.error == PANIO_SYM_framing && cursor == length && reg[7] == 4);
  reg[7] = 0;
  reg[0x40] = 0x10;
  caps[0] = 0;
  receive(caps, sizeof caps);
  op = (panio_fusb302_op_t){0};
  RUN(fusb302_read_capabilities);
  assert(!op.result.ok && op.result.error == PANIO_SYM_framing && cursor == length && reg[7] == 4);
  const uint8_t reject[] = {0xe0, 0x64, 1, 1, 2, 3, 4};
  receive(reject, sizeof reject);
  op = (panio_fusb302_op_t){.index = 1, .max_current_ma = 500};
  RUN(fusb302_request_pdo);
  assert(!op.result.ok && op.result.error == PANIO_SYM_rejected);
}

static void phy_unrelated_frames(void) {
  address = 0x22;
  reg[0x40] = 0x10;
  panio_fusb302_t dev = {.address = 0x22, .pdos = {.data = pdos, .capacity = 7}};
  panio_fusb302_op_t op = {0};
  const uint8_t good_crc[] = {0xe0, 0x61, 1, 0, 0, 0, 0};
  receive(good_crc, sizeof good_crc);
  repeat_frames = 120;
  elapsed = 0;
  RUN(fusb302_read_capabilities);
  assert(!op.result.ok && op.result.error == PANIO_SYM_timeout);
  assert(!elapsed && repeat_frames == 1);
}

static void charger_test(void) {
  address = 0x75;
  panio_ip236x_t dev = {.address = 0x75, .int_pin = 7, .chip = PANIO_IP2368};
  panio_ip236x_op_t op = {0};
  elapsed = 0;
  reg[0x31] = 0x20;
  reg[0x32] = 0x40;
  reg[0x50] = 0x39;
  reg[0x51] = 0x30;
  reg[0x52] = 0x20;
  reg[0x53] = 0x4e;
  reg[0x6e] = 0x33;
  reg[0x6f] = 7;
  reg[0x70] = 0x19;
  reg[0x71] = 0xfc;
  RUN(ip236x_read);
  assert(op.result.ok && op.result.value.charging && op.result.value.fastCharge);
  assert(!op.result.value.discharging && op.result.value.batteryMv == 12345 &&
         op.result.value.busMv == 20000);
  assert(op.result.value.batteryMa == 1843 && op.result.value.busMa == 64537u);
  assert(elapsed == 100 && high && release_pin && pin_writes == 1 && pin_reads == 1);
  assert(ip_reads == sizeof ip_regs);
  elapsed = 0;
  op = (panio_ip236x_op_t){0};
  CONTEND(ip236x, ip236x_read);
  assert(elapsed == 1200 && pin_reads == 3 && pin_writes == 1);
}

static void charger_variants(void) {
  address = 0x75;
  panio_ip236x_t dev = {.address = 0x75};
  panio_ip236x_op_t op;
  high = false;
  pin_reads = 0;
  const uint8_t chips[] = {PANIO_IP2366, PANIO_IP2363, PANIO_IP2369};
  for (size_t i = 0; i < sizeof chips; i++) {
    dev.chip = chips[i];
    dev.int_pin = dev.chip == PANIO_IP2363 ? 7 : PANIO_PIN_NONE;
    op = (panio_ip236x_op_t){0};
    reg[0x31] = 0x48;
    reg[0x32] = 0;
    RUN(ip236x_read);
    assert(op.result.ok && op.result.value.discharging == (dev.chip != PANIO_IP2363));
    assert(op.result.value.fastCharge == (dev.chip == PANIO_IP2369));
    assert(!pin_reads && !high);
  }
}

static void sw_test(void) {
  address = 0x3c;
  panio_sw2303_t dev = {.address = 0x3c};
  panio_sw2303_op_t op = {0};
  reg[1] = 2;
  reg[6] = 0xf7;
  reg[0x31] = 75;
  reg[0x33] = 20;
  CONTEND(sw2303, sw2303_read);
  assert(op.result.ok && op.result.value.busMv == 9000 && op.result.value.busMa == 1000);
  assert(op.result.value.protocol == 7 && op.result.value.online);
  reg[1] = 0;
  op = (panio_sw2303_op_t){0};
  RUN(sw2303_read);
  assert(op.result.ok && !op.result.value.online);
  fault = PANIO_ERR_NACK;
  op = (panio_sw2303_op_t){0};
  RUN(sw2303_read);
  assert(!op.result.ok && op.result.error == PANIO_SYM_nack);
}
int main(void) {
  ap_test();
  ap_requests();
  phy_test();
  phy_negotiate();
  phy_frames();
  phy_unrelated_frames();
  charger_test();
  charger_variants();
  sw_test();
  return 0;
}
`;

function run(cmd: string[], source = "") {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, {
    cwd: root,
    stdin: Buffer.from(source),
  });
  expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
  return stdout.toString();
}
test("USB-PD and charger transactions on the C11 HAL under ASan/UBSan", async () => {
  const dir = await mkdtemp(join(root, ".wave2b-"));
  try {
    const path = join(dir, "drivers");
    run(
      [
        "cc",
        ...flags,
        "-fsanitize=address,undefined",
        "-fno-sanitize-recover=all",
        "-x",
        "c",
        "-",
        "-o",
        path,
      ],
      harness,
    );
    run([path]);
  } finally {
    await rm(dir, { recursive: true });
  }
});

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;
test.skipIf(!avr)("ATmega328P USB-PD and charger SRAM budgets", async () => {
  const dir = await mkdtemp(join(root, ".wave2b-"));
  try {
    const tool = join(avr ?? "", "bin", "avr-");
    const path = join(dir, "drivers.o");
    const names = ["ap33772s", "fusb302", "ip236x", "sw2303"];
    const symbols = names.flatMap((name) => [name, `${name}_op`]);
    const sizes = symbols.map((name) => `panio_${name}_t size_${name};`).join("\n");
    expect(run([`${tool}gcc`, "-dumpversion"]).trim()).toBe("7.3.0");
    run(
      [`${tool}gcc`, "-mmcu=atmega328p", ...flags, "-x", "c", "-", "-c", "-o", path],
      harness + sizes,
    );
    const output = run([`${tool}nm`, "-S", "-t", "d", path]);
    const measured = Object.fromEntries(
      [...output.matchAll(/(\d+) [BC] size_(\w+)$/gmu)].map(([, bytes, name]) => [
        name,
        Number(bytes),
      ]),
    );
    expect(Object.keys(measured).toSorted()).toEqual(symbols.toSorted());
    for (const name of names) {
      expect(measured[name] + measured[`${name}_op`]).toBeLessThanOrEqual(128);
    }
    console.log("ATmega328P SRAM (bytes)", measured);
  } finally {
    await rm(dir, { recursive: true });
  }
});
