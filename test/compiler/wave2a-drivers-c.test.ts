import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { doctor } from "#builder";

const ROOT = join(import.meta.dir, "../..");
const FLAGS = [
  "-std=c11",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-Iruntime/include",
  "-Iruntime/rt",
  "-Itest/runtime",
  "-Ipackages/compiler/src/drivers",
];

// Stand-ins for the compiler's generated device and task frame declarations.
const TYPES = String.raw`
#include <assert.h>
#include <math.h>
#include <string.h>
#include "mock_hal.h"

enum {
  PANIO_SYM_nack = 1, PANIO_SYM_timeout, PANIO_SYM_arbitration_lost, PANIO_SYM_bus_error,
  PANIO_SYM_wrong_chip_id, PANIO_SYM_not_initialized, PANIO_SYM_overrun,
  PANIO_SYM_sensor_error, PANIO_SYM_invalid_region
};

typedef struct { bool ok; uint8_t error; } status_t;
typedef struct { uint8_t *data; int16_t width, height; bool mono1; } panio_canvas_t;

typedef struct {
  panio_canvas_t canvas;
  uint32_t freq_hz;
  uint8_t args[4], command, bus, sck, mosi, cs, dc, rst;
  bool busy;
} panio_ili9341_t;
typedef struct {
  const uint8_t *data;
  uint16_t len, cursor, step;
  panio_err_t err;
  status_t result;
  uint8_t phase, settle_ms, retries, left;
} panio_ili9341_op_t;
/* Without shift16, tx holds a row of the canvas: 3 * width bytes. */
typedef struct {
  panio_canvas_t canvas;
  uint8_t *tx;
  uint32_t freq_hz;
  uint8_t args[8], command[2], bus, sck, mosi, cs, dc, rst;
  bool shift16, busy;
} panio_ili9486_t;
typedef struct {
  const uint8_t *data;
  int32_t x, y;
  uint16_t len, cursor, step;
  panio_err_t err;
  status_t result;
  uint8_t phase, settle_ms, retries, left;
} panio_ili9486_op_t;

/* tx holds eight rows of the canvas: 8 * ((width + 7) / 8) bytes. */
typedef struct {
  panio_canvas_t canvas;
  uint8_t *tx;
  uint32_t freq_hz;
  uint8_t args[4], command, bus, sck, mosi, cs, dc, rst, busy_pin;
  bool busy;
} panio_ssd1680_t;
typedef struct {
  const uint8_t *data;
  uint16_t len, polls, step;
  panio_err_t err;
  status_t result;
  uint8_t phase, settle_ms, retries;
} panio_ssd1680_op_t;

typedef struct { uint8_t bus, address, state; } panio_regs_t;
typedef struct {
  panio_err_t err;
  uint8_t step, retries, polls, address, filled, id, expected, tx[2];
  bool is_turn;
} panio_regs_op_t;
typedef struct { panio_regs_op_t io; status_t result; } panio_regs_init_op_t;
typedef struct {
  panio_regs_op_t io;
  uint8_t rx[14];
  struct { bool ok; uint8_t error; struct { float ax, ay, az, gx, gy, gz, tempC; } value; } reading;
} panio_mpu6axis_op_t;
typedef struct { panio_regs_t regs; uint8_t adjustment[3]; } panio_mpu9axis_t;
typedef struct {
  panio_regs_op_t io;
  uint8_t rx[22];
  struct {
    bool ok;
    uint8_t error;
    struct { float ax, ay, az, gx, gy, gz, tempC, mx, my, mz; } value;
  } reading;
} panio_mpu9axis_op_t;
typedef struct {
  panio_regs_op_t io;
  uint8_t rx[11];
  struct { bool ok; uint8_t error; struct { uint16_t x, y, x2, y2; uint8_t touches; } value; } reading;
} panio_ft6336u_op_t;
typedef struct {
  panio_regs_op_t io;
  uint8_t rx[6];
  struct { bool ok; uint8_t error; struct { float x, y, z; } value; } reading;
} panio_adxl345_op_t;
typedef struct {
  panio_regs_op_t io;
  uint8_t rx[7];
  struct { bool ok; uint8_t error; struct { float xUt, yUt, zUt; } value; } reading;
} panio_qmc5883l_op_t;
typedef struct {
  panio_regs_op_t io;
  uint8_t rx[8];
  struct { bool ok; uint8_t error; struct { float gx, gy, gz, tempC; } value; } reading;
} panio_itg3205_op_t;
typedef struct { panio_regs_t regs; uint8_t calibration[22]; } panio_bmp085_t;
typedef struct {
  panio_regs_op_t io;
  uint8_t rx[5];
  struct {
    bool ok;
    uint8_t error;
    struct { float temperatureC; uint32_t pressurePa; } value;
  } reading;
} panio_bmp085_op_t;

typedef struct {
  uint32_t freq_hz;
  uint8_t tx[6], rx[6], bus, sck, mosi, miso, cs, rst;
  bool busy;
} panio_rc522_t;
typedef struct {
  panio_err_t err;
  uint8_t step, phase, retries, pause_ms, len, exchange, stage, row, polls;
  bool is_turn;
  status_t result;
  struct {
    bool ok;
    uint8_t error;
    struct { bool present; uint8_t uidLen, uid0, uid1, uid2, uid3; } value;
  } card;
} panio_rc522_op_t;
`;

const HARNESS = String.raw`
static panio_rt_t rt;

/* I2C chips as register files. Writes are logged as {address, register, value}. */
static uint8_t chips[0x78][256];
static bool attached[0x78];
static uint8_t writes[64][3], write_count, i2c_busy;
static uint16_t bmp_ut;
static uint8_t bmp_up[3];
static uint32_t bmp_done_ms;
/* Of the AK8963 at 0x0C. */
static struct { uint32_t mode_ms, sample_ms; uint8_t mode; bool is_stopped; } mag;

static void write_mag(uint8_t reg, uint8_t value) {
  if (reg != 0x0A) return;
  assert(value == 0 || (mag.mode == 0 && mock.now_ms > mag.mode_ms));
  mag.mode = value;
  mag.mode_ms = mock.now_ms;
  mag.sample_ms = mock.now_ms + 10;
}

static void read_mag(uint8_t reg, uint8_t *file) {
  bool is_ready = mag.mode == 0x16 && mock.now_ms >= mag.sample_ms && !mag.is_stopped;
  assert(reg != 0x10 || mag.mode == 0x0F);
  assert(reg != 0x03 || is_ready);
  file[0x02] = is_ready;
  if (reg == 0x03) mag.sample_ms = mock.now_ms + 10;
}

static panio_err_t transfer_i2c(uint8_t bus, uint8_t address, const uint8_t *tx, uint16_t n,
                                uint8_t *rx, uint16_t len, uint8_t task, panio_err_t *err) {
  if (i2c_busy) {
    i2c_busy--;
    return PANIO_ERR_BUSY;
  }
  mock.i2c_result = attached[address] ? PANIO_OK : PANIO_ERR_NACK;
  uint8_t *file = chips[address];
  if (n == 2) {
    file[tx[0]] = tx[1];
    const uint8_t entry[] = {address, tx[0], tx[1]};
    memcpy(writes[write_count++], entry, sizeof entry);
    if (address == 0x0C) write_mag(tx[0], tx[1]);
    if (address == 0x77) bmp_done_ms = mock.now_ms + 7; /* a transfer of 1 ms, then 4.5 ms + 1 tick */
    if (address == 0x77 && tx[1] == 0x2E) {
      file[0xF6] = (uint8_t)(bmp_ut >> 8);
      file[0xF7] = (uint8_t)bmp_ut;
    } else if (address == 0x77) {
      memcpy(&file[0xF6], bmp_up, sizeof bmp_up);
    }
  }
  if (address == 0x77 && tx[0] == 0xF6) assert(mock.now_ms >= bmp_done_ms);
  if (address == 0x0C && len != 0) read_mag(tx[0], file);
  if (len != 0) memcpy(mock.i2c_reply, &file[tx[0]], len);
  return panio_hal_i2c_write_read_async(bus, address, tx, n, rx, len, task, err);
}

/* Each SPI bus has one configuration at a time and is busy until its transfer completes. */
enum { LCD_CS = 17, LCD_DC = 20, LCD_RST = 21, LCD_BUSY = 22, CARD_CS = 13, COMMAND = 0x100 };
static struct { uint32_t busy_until, hz; uint8_t cs, mode, miso; } spi[2];
static uint16_t wire[3000], wire_len, wire_calls;
static uint32_t wire_ms[3000];

static panio_err_t configure_spi(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck, uint8_t cs,
                                 uint32_t hz, uint8_t mode) {
  if (mock.now_ms < spi[bus].busy_until) return PANIO_ERR_BUSY;
  spi[bus].cs = cs;
  spi[bus].hz = hz;
  spi[bus].mode = mode;
  spi[bus].miso = miso;
  return panio_hal_spi_configure(bus, mosi, miso, sck, cs, hz, mode);
}

/* An MFRC522 with a card in front of it. */
static struct {
  uint8_t regs[64], fifo[8], level, sent[8], sent_len, uid[4];
  /* Of the answers to requests and to anticollision: errors, missing bytes, bits of the last one. */
  struct { uint8_t errors, missing, bits; } request, select;
  uint8_t stuck;
  bool present, is_ready, garbled, is_dead, is_unwired;
} reader;

static void answer(const uint8_t *bytes, uint8_t len) {
  memcpy(reader.fifo, bytes, len);
  reader.level = len;
  reader.regs[0x04] |= 0x20;
}

static void transceive(void) {
  uint8_t bits = reader.regs[0x0D] & 7;
  bool requests = reader.level == 1 && reader.fifo[0] == 0x26 && bits == 7;
  bool selects = reader.level == 2 && reader.fifo[0] == 0x93 && reader.fifo[1] == 0x20 && bits == 0;
  bool is_on = (reader.regs[0x14] & 3) == 3 && reader.regs[0x15] == 0x40 && reader.present;
  bool was_ready = reader.is_ready;
  reader.level = 0;
  reader.regs[0x06] = reader.regs[0x0C] = 0;
  if (reader.is_dead) return;
  if (is_on && requests && !was_ready) {
    reader.is_ready = true;
    answer((const uint8_t[]){0x04, 0x00}, 2 - reader.request.missing);
    reader.regs[0x06] = reader.request.errors;
    reader.regs[0x0C] = reader.request.bits;
  } else if (is_on && selects && was_ready) {
    const uint8_t *u = reader.uid;
    uint8_t check = u[0] ^ u[1] ^ u[2] ^ u[3] ^ reader.garbled;
    answer((const uint8_t[]){u[0], u[1], u[2], u[3], check}, 5 - reader.select.missing);
    reader.regs[0x06] = reader.select.errors;
    reader.regs[0x0C] = reader.select.bits;
  } else {
    reader.is_ready = false;
    if (reader.regs[0x2A] == 0x8D) reader.regs[0x04] |= 0x01;
  }
}

static void write_reader(uint8_t reg, uint8_t value) {
  if (reg == 0x09) {
    reader.fifo[reader.level++] = value;
  } else if (reg == 0x0A) {
    reader.level = 0;
  } else if (reg == 0x04) {
    reader.regs[reg] &= (uint8_t)~value;
  } else {
    reader.regs[reg] = value;
  }
  if (reg == 0x01 && value == 0x0F) {
    memset(reader.regs, 0, sizeof reader.regs);
    reader.regs[0x01] = 0x20;
    reader.regs[0x14] = 0x80;
    reader.regs[0x37] = 0x92;
  }
  if (reg == 0x0D && (value & 0x80) && reader.regs[0x01] == 0x0C) transceive();
}

static uint8_t read_reader(uint8_t reg) {
  if (reg == 0x0A) return reader.level;
  if (reg != 0x09 || reader.level == 0) return reader.regs[reg];
  uint8_t first = reader.fifo[0];
  reader.level--;
  memmove(reader.fifo, reader.fifo + 1, reader.level);
  return first;
}

static void exchange(const uint8_t *tx, uint8_t *rx, size_t len) {
  uint8_t reg = (tx[0] >> 1) & 0x3F;
  assert(!(tx[0] & 1));
  if (!(tx[0] & 0x80)) {
    for (size_t i = 1; i < len; i++) write_reader(reg, tx[i]);
    return;
  }
  assert(tx[len - 1] == 0);
  for (size_t i = 1; i < len; i++) {
    assert(tx[i - 1] & 0x80);
    rx[i] = reader.is_unwired ? reader.stuck : read_reader((tx[i - 1] >> 1) & 0x3F);
  }
}

static panio_err_t transfer_spi(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                uint8_t task, panio_err_t *err) {
  assert(len != 0);
  if (mock.now_ms < spi[bus].busy_until) return PANIO_ERR_BUSY;
  spi[bus].busy_until = mock.now_ms + 1;
  if (spi[bus].cs == CARD_CS) {
    exchange(tx, rx, len);
    static const uint8_t none[1];
    return panio_hal_spi_write_async(bus, none, 0, task, err);
  }
  assert(spi[bus].cs == LCD_CS);
  wire_calls++;
  for (size_t i = 0; i < len; i++) {
    wire_ms[wire_len] = mock.now_ms;
    wire[wire_len++] = mock.levels[LCD_DC] ? tx[i] : COMMAND | tx[i];
  }
  return panio_hal_spi_write_async(bus, tx, 0, task, err);
}

#define panio_hal_spi_configure configure_spi
#define panio_hal_spi_transfer_async transfer_spi
#define panio_hal_spi_write_async(bus, tx, len, task, err) \
  transfer_spi(bus, tx, NULL, len, task, err)
#define panio_hal_i2c_write_read_async transfer_i2c
#define panio_hal_i2c_write_async(bus, addr, tx, n, task, err) \
  transfer_i2c(bus, addr, tx, n, NULL, 0, task, err)

#include "i2c.c"
#include "mpu9xxx.c"
#include "gy85.c"
#include "ft6336u.c"
#include "ili9341.c"
#include "ili9486.c"
#include "ssd1680.c"
#include "rc522.c"

static void reset(void) {
  mock_reset(0);
  panio_rt_init(&rt);
  memset(chips, 0, sizeof chips);
  memset(attached, 0, sizeof attached);
  memset(spi, 0, sizeof spi);
  memset(&reader, 0, sizeof reader);
  memset(&mag, 0, sizeof mag);
  write_count = i2c_busy = 0;
  wire_len = wire_calls = 0;
}

static void run(uint32_t ms) { mock_run_for(&rt, ms); }

static void start(panio_poll_fn_t poll, void *op) {
  assert(panio_rt_spawn(&rt, poll, op) != PANIO_TASK_NONE);
  run(0);
}

#define TASK(name, dev) static panio_poll_t name(void *op, const panio_ctx_t *ctx) { \
  return panio_##name(&dev, op, ctx); \
}
#define CLOSE(actual, expected) assert(fabsf((actual) - (expected)) < 0.0002f)
#define CHIP(address, first, ...) do { \
  const uint8_t bytes[] = {__VA_ARGS__}; \
  attached[address] = true; \
  memcpy(&chips[address][first], bytes, sizeof bytes); \
} while (0)
#define WROTE(...) do { \
  const uint8_t expected[][3] = {__VA_ARGS__}; \
  assert(write_count == sizeof expected / 3); \
  assert(memcmp(writes, expected, sizeof expected) == 0); \
  write_count = 0; \
} while (0)
`;

const SENSORS = String.raw`
static panio_mpu9axis_t imu = {.regs = {.address = 0x68}};
static panio_regs_t touch = {.address = 0x38};
TASK(mpu6500_init, imu.regs)
TASK(mpu6886_init, imu.regs)
TASK(mpu9250_init, imu)
TASK(mpu9255_init, imu)
TASK(mpu6500_read, imu.regs)
TASK(mpu6886_read, imu.regs)
TASK(mpu9250_read, imu)
TASK(ft6336u_init, touch)
TASK(ft6336u_read, touch)

static status_t init_with(panio_poll_fn_t init) {
  panio_regs_init_op_t op = {0};
  start(init, &op);
  run(100);
  return op.result;
}

/* 1 g, -0.5 g, 2 g - 1, raw temperature 3339, 1, -1 and 250 degrees per second. */
#define MOTION 0x40, 0, 0xE0, 0, 0x7F, 0xFF, 0x0D, 0x0B, 0, 0x83, 0xFF, 0x7D, 0x7F, 0xEE

static void check_6axis(void) {
  reset();
  CHIP(0x68, 0x3B, MOTION);
  panio_mpu6axis_op_t early = {0}, cold = {0}, warm = {0};
  start(mpu6500_read, &early);
  assert(!early.reading.ok && early.reading.error == PANIO_SYM_not_initialized);
  chips[0x68][0x75] = 0x70;
  panio_regs_init_op_t init = {0};
  i2c_busy = 3;
  start(mpu6500_init, &init);
  run(54);
  WROTE({0x68, 0x6B, 1});
  assert(!init.result.ok);
  run(4);
  assert(init.result.ok);
  WROTE({0x68, 0x1B, 0}, {0x68, 0x1C, 0});
  start(mpu6500_read, &cold);
  run(1);
  assert(cold.reading.ok);
  CLOSE(cold.reading.value.ax, 1);
  CLOSE(cold.reading.value.ay, -0.5f);
  CLOSE(cold.reading.value.az, 1.99994f);
  CLOSE(cold.reading.value.gx, 1);
  CLOSE(cold.reading.value.gy, -1);
  CLOSE(cold.reading.value.gz, 250);
  CLOSE(cold.reading.value.tempC, 31.0009f);
  assert(init_with(mpu6886_init).error == PANIO_SYM_wrong_chip_id);
  assert(imu.regs.state == PANIO_REGS_UNINIT);
  chips[0x68][0x75] = 0x19;
  assert(init_with(mpu6886_init).ok);
  start(mpu6886_read, &warm);
  run(1);
  CLOSE(warm.reading.value.tempC, 35.2173f);
}

/* The settling time of an init belongs to it: a second init and a read wait for their turn. */
static void check_overlapping_operations(void) {
  reset();
  CHIP(0x68, 0x3B, MOTION);
  chips[0x68][0x75] = 0x70;
  imu.regs.state = PANIO_REGS_UNINIT;
  panio_regs_init_op_t first = {0}, second = {0};
  panio_mpu6axis_op_t read = {0};
  start(mpu6500_init, &first);
  run(10);
  start(mpu6500_init, &second);
  start(mpu6500_read, &read);
  run(20);
  assert(imu.regs.state == PANIO_REGS_INITING);
  WROTE({0x68, 0x6B, 1});
  assert(!read.reading.ok && !read.reading.error);
  run(120);
  assert(first.result.ok && second.result.ok && read.reading.ok);
  assert(imu.regs.state == PANIO_REGS_READY);
  WROTE({0x68, 0x1B, 0}, {0x68, 0x1C, 0}, {0x68, 0x6B, 1}, {0x68, 0x1B, 0}, {0x68, 0x1C, 0});
}

static panio_mpu9axis_op_t read_9axis(void) {
  panio_mpu9axis_op_t op = {0};
  start(mpu9250_read, &op);
  run(40);
  assert(op.reading.ok || op.reading.error);
  return op;
}

static void check_9axis(void) {
  reset();
  imu.regs.state = PANIO_REGS_UNINIT;
  CHIP(0x68, 0x3B, MOTION);
  CHIP(0x0C, 0x03, 0x64, 0, 0x9C, 0xFF, 0xFF, 0x7F, 0x10);
  CHIP(0x0C, 0x10, 176, 128, 80);
  chips[0x68][0x75] = 0x71;
  assert(init_with(mpu9250_init).error == PANIO_SYM_wrong_chip_id);
  chips[0x0C][0] = 0x48;
  write_count = 0;
  assert(init_with(mpu9250_init).ok);
  WROTE({0x68, 0x6B, 1}, {0x68, 0x1B, 0}, {0x68, 0x1C, 0}, {0x68, 0x37, 2}, {0x0C, 0x0A, 0},
        {0x0C, 0x0A, 0x0F}, {0x0C, 0x0A, 0}, {0x0C, 0x0A, 0x16});
  panio_mpu9axis_op_t read = read_9axis();
  assert(read.reading.ok);
  CLOSE(read.reading.value.ax, 1);
  CLOSE(read.reading.value.gz, 250);
  CLOSE(read.reading.value.tempC, 31.0009f);
  CLOSE(read.reading.value.mx, 15 * 1.1875f);
  CLOSE(read.reading.value.my, -15);
  assert(fabsf(read.reading.value.mz - 4915.05f * 0.8125f) < 0.01f);
  attached[0x0C] = false;
  assert(read_9axis().reading.error == PANIO_SYM_nack);
  assert(imu.regs.state == PANIO_REGS_READY);
  attached[0x0C] = true;
  assert(init_with(mpu9255_init).error == PANIO_SYM_wrong_chip_id);
  chips[0x68][0x75] = 0x73;
  assert(init_with(mpu9255_init).ok);
  attached[0x68] = false;
  assert(init_with(mpu9255_init).error == PANIO_SYM_nack);
  assert(imu.regs.state == PANIO_REGS_UNINIT);
}

/* read_mag asserts that data is read once per sample. */
static void check_invalid_field(void) {
  reset();
  imu.regs.state = PANIO_REGS_UNINIT;
  CHIP(0x68, 0x3B, MOTION);
  CHIP(0x0C, 0x03, 0x64, 0, 0x9C, 0xFF, 0xFF, 0x7F, 0x18);
  chips[0x68][0x75] = 0x71;
  chips[0x0C][0] = 0x48;
  assert(init_with(mpu9250_init).ok);
  assert(read_9axis().reading.error == PANIO_SYM_sensor_error);
  chips[0x0C][0x09] = 0x10;
  panio_mpu9axis_op_t first = {0}, second = {0};
  start(mpu9250_read, &first);
  start(mpu9250_read, &second);
  run(3);
  assert(first.reading.ok && !second.reading.ok && !second.reading.error);
  run(12);
  assert(second.reading.ok);
  mag.is_stopped = true;
  assert(read_9axis().reading.error == PANIO_SYM_timeout);
}

static panio_ft6336u_op_t touched(void) {
  panio_ft6336u_op_t op = {0};
  start(ft6336u_read, &op);
  run(1);
  assert(op.reading.ok);
  return op;
}

static void check_touch(void) {
  reset();
  CHIP(0x38, 0x02, 2, 0x81, 0x3F, 0x10, 0xEF, 0, 0, 0x80, 0x05, 0x21, 0x02);
  chips[0x38][0xA8] = 0x11;
  chips[0x38][0xA3] = 0x36;
  assert(init_with(ft6336u_init).error == PANIO_SYM_wrong_chip_id);
  chips[0x38][0xA8] = chips[0x38][0xA3] = 0x01;
  assert(init_with(ft6336u_init).error == PANIO_SYM_wrong_chip_id);
  chips[0x38][0xA3] = 0x64;
  assert(init_with(ft6336u_init).ok);
  chips[0x38][0xA8] = 0x21;
  assert(init_with(ft6336u_init).error == PANIO_SYM_wrong_chip_id);
  chips[0x38][0xA8] = 0x11;
  assert(init_with(ft6336u_init).ok);
  panio_ft6336u_op_t op = touched();
  assert(op.reading.value.touches == 2);
  assert(op.reading.value.x == 319 && op.reading.value.y == 239);
  assert(op.reading.value.x2 == 5 && op.reading.value.y2 == 258);
  chips[0x38][0x02] = 1;
  op = touched();
  assert(op.reading.value.touches == 1 && op.reading.value.x == 319 && op.reading.value.x2 == 0);
  chips[0x38][0x02] = 0;
  op = touched();
  assert(op.reading.value.touches == 0 && op.reading.value.x == 0 && op.reading.value.y == 0);
  chips[0x38][0x02] = 0xFF;
  assert(touched().reading.value.touches == 0);
}

static panio_regs_t accel = {.address = 0x53}, compass = {.address = 0x0D};
static panio_regs_t gyro = {.address = 0x68};
static panio_bmp085_t baro = {.regs = {.address = 0x77}};
TASK(adxl345_init, accel)
TASK(adxl345_read, accel)
TASK(qmc5883l_init, compass)
TASK(qmc5883l_read, compass)
TASK(itg3205_init, gyro)
TASK(itg3205_read, gyro)
TASK(bmp085_init, baro)
TASK(bmp085_read, baro)

static void check_gy85(void) {
  reset();
  CHIP(0x53, 0x32, 0x00, 0x01, 0x00, 0xFF, 0x0A, 0x00);
  CHIP(0x0D, 0x00, 0x2C, 0x01, 0xD4, 0xFE, 0xFF, 0x7F, 0x01);
  CHIP(0x68, 0x1B, 0xCC, 0x70, 0x00, 0x73, 0xFF, 0x8D, 0x7F, 0xFF);
  assert(init_with(adxl345_init).error == PANIO_SYM_wrong_chip_id);
  chips[0x53][0x00] = 0xE5;
  assert(init_with(adxl345_init).ok && init_with(qmc5883l_init).ok && init_with(itg3205_init).ok);
  WROTE({0x53, 0x31, 8}, {0x53, 0x2D, 8}, {0x0D, 0x0B, 1}, {0x0D, 0x09, 0x1D}, {0x68, 0x3E, 1},
        {0x68, 0x16, 0x18});
  panio_adxl345_op_t g = {0};
  panio_qmc5883l_op_t ut = {0};
  panio_itg3205_op_t dps = {0};
  start(adxl345_read, &g);
  start(qmc5883l_read, &ut);
  start(itg3205_read, &dps);
  run(5);
  assert(g.reading.ok && ut.reading.ok && dps.reading.ok);
  CLOSE(g.reading.value.x, 0.9984f);
  CLOSE(g.reading.value.y, -0.9984f);
  CLOSE(g.reading.value.z, 0.039f);
  CLOSE(ut.reading.value.xUt, 10);
  CLOSE(ut.reading.value.yUt, -10);
  assert(fabsf(ut.reading.value.zUt - 1092.2333f) < 0.001f);
  CLOSE(dps.reading.value.tempC, 35);
  CLOSE(dps.reading.value.gx, 8);
  CLOSE(dps.reading.value.gy, -8);
  assert(fabsf(dps.reading.value.gz - 2279.443f) < 0.001f);
  chips[0x0D][0x06] = 0x03;
  ut = (panio_qmc5883l_op_t){0};
  start(qmc5883l_read, &ut);
  run(5);
  assert(!ut.reading.ok && ut.reading.error == PANIO_SYM_sensor_error);
}

/* The example of the datasheet: 15.0 degrees and 69964 Pa. */
#define TRIMMING 0x01, 0x98, 0xFF, 0xB8, 0xC7, 0xD1, 0x7F, 0xE5, 0x7F, 0xF5, 0x5A, 0x71, 0x18, \
                 0x2E, 0x00, 0x04, 0x80, 0x00, 0xDD, 0xF9, 0x0B, 0x34

static void check_bmp085(void) {
  reset();
  baro.regs.state = PANIO_REGS_UNINIT;
  CHIP(0x77, 0xAA, TRIMMING);
  bmp_ut = 27898;
  bmp_up[0] = 23843 >> 8;
  bmp_up[1] = 23843 & 0xFF;
  bmp_up[2] = 0xC0;
  panio_bmp085_op_t early = {0}, first = {0}, second = {0};
  start(bmp085_read, &early);
  assert(early.reading.error == PANIO_SYM_not_initialized);
  assert(init_with(bmp085_init).error == PANIO_SYM_wrong_chip_id);
  chips[0x77][0xD0] = 0x55;
  assert(init_with(bmp085_init).ok);
  i2c_busy = 1;
  start(bmp085_read, &first);
  start(bmp085_read, &second);
  run(12);
  assert(!first.reading.ok);
  WROTE({0x77, 0xF4, 0x2E}, {0x77, 0xF4, 0x34});
  run(6);
  assert(first.reading.ok && !second.reading.ok);
  assert(first.reading.value.pressurePa == 69964);
  CLOSE(first.reading.value.temperatureC, 15);
  run(20);
  assert(second.reading.ok && second.reading.value.pressurePa == 69964);
  WROTE({0x77, 0xF4, 0x2E}, {0x77, 0xF4, 0x34});
}

/* No word of a calibration is 0 or 0xFFFF. */
static void check_invalid_calibration(void) {
  for (uint8_t word = 0; word < 11; word++) {
    for (uint8_t fill = 0; fill < 2; fill++) {
      reset();
      CHIP(0x77, 0xAA, TRIMMING);
      chips[0x77][0xD0] = 0x55;
      memset(&chips[0x77][0xAA + 2 * word], fill ? 0xFF : 0, 2);
      assert(init_with(bmp085_init).error == PANIO_SYM_sensor_error);
      panio_bmp085_op_t read = {0};
      start(bmp085_read, &read);
      assert(read.reading.error == PANIO_SYM_not_initialized);
    }
  }
}

/* No calibration may divide by zero or overflow. */
static void check_damaged_bmp085(void) {
  const uint8_t fill[] = {0x00, 0xFF, 0x7F, 0x80};
  for (uint8_t i = 0; i < 4; i++) {
    for (uint32_t raw = 0; raw <= 0xFFFF; raw += 257) {
      memset(baro.calibration, fill[i], sizeof baro.calibration);
      int32_t heat = panio_bmp085_heat(&baro, (int32_t)raw);
      panio_bmp085_pressure(&baro, raw, heat);
      panio_bmp085_pressure(&baro, 0xFFFF - raw, heat);
    }
  }
}
`;

const DISPLAYS = String.raw`
enum { WIDTH = 3, HEIGHT = 20, BYTES = WIDTH * HEIGHT * 2 };
static uint8_t pixels[BYTES];
#define PANEL(hz) {.canvas = {pixels, WIDTH, HEIGHT, false}, .freq_hz = hz, .sck = 18, .mosi = 19, \
                   .cs = LCD_CS, .dc = LCD_DC, .rst = LCD_RST}
static panio_ili9341_t small = PANEL(10000000);
static panio_ili9486_t large = PANEL(15000000);
static uint8_t row[320 * 3];
TASK(ili9341_init, small)
TASK(ili9341_flush, small)
TASK(ili9486_init, large)
TASK(ili9486_flush, large)
TASK(ili9486_flush_region, large)

static uint16_t sent_at(uint8_t command) {
  for (uint16_t i = 0; i < wire_len; i++) {
    if (wire[i] == (COMMAND | command)) return i;
  }
  assert(false);
  return 0;
}

static void check_args(uint8_t command, uint8_t count, uint8_t first, uint8_t last) {
  uint16_t at = sent_at(command);
  for (uint8_t i = 1; i <= count; i++) assert(wire[at + i] < COMMAND);
  assert(wire[at + 1] == first && wire[at + count] == last && wire[at + count + 1] >= COMMAND);
}

static uint32_t pause_after(uint8_t command) {
  uint16_t at = sent_at(command);
  return wire_ms[at + 1] - wire_ms[at];
}

static void check_ili9341_init(void) {
  reset();
  panio_ili9341_attach(&small);
  assert(spi[0].cs == LCD_CS && spi[0].mode == 0 && spi[0].hz == 10000000);
  assert(spi[0].miso == PANIO_PIN_NONE);
  panio_ili9341_op_t init = {0};
  mock.levels[LCD_RST] = true;
  start(ili9341_init, &init);
  assert(!mock.levels[LCD_RST]);
  run(10);
  assert(mock.levels[LCD_RST]);
  run(119);
  assert(!wire_len);
  run(400);
  assert(init.result.ok && !small.busy);
  const uint16_t first[] = {0x1EF, 3, 0x80, 2, 0x1CF, 0, 0xC1, 0x30, 0x1ED, 0x64, 3, 0x12, 0x81};
  assert(!memcmp(wire, first, sizeof first));
  check_args(0xCB, 5, 0x39, 0x02);
  check_args(0xC5, 2, 0x3E, 0x28);
  check_args(0x36, 1, 0x48, 0x48);
  check_args(0x3A, 1, 0x55, 0x55);
  check_args(0xB6, 3, 0x08, 0x27);
  check_args(0xE0, 15, 0x0F, 0x00);
  check_args(0xE1, 15, 0x00, 0x0F);
  assert(wire[wire_len - 2] == 0x111 && wire[wire_len - 1] == 0x129);
  assert(pause_after(0x11) >= 120);
}

/* Behind the shift registers, bytes come as the lower half of a word. */
static void halve_wire(uint16_t from, uint16_t to) {
  uint16_t at = from;
  for (uint16_t i = from; i < to; i += 2) {
    assert((wire[i] & 0xFF) == 0 && (wire[i] & COMMAND) == (wire[i + 1] & COMMAND));
    wire_ms[at] = wire_ms[i + 1];
    wire[at++] = wire[i + 1];
  }
  memmove(&wire[at], &wire[to], (size_t)(wire_len - to) * sizeof *wire);
  wire_len = (uint16_t)(wire_len - (to - at));
}

static void init_ili9486(bool shift16) {
  reset();
  large.shift16 = shift16;
  large.tx = shift16 ? NULL : row;
  panio_ili9486_attach(&large);
  assert(spi[0].hz == 15000000);
  panio_ili9486_op_t init = {0};
  start(ili9486_init, &init);
  while (!wire_len || wire[wire_len - 1] != 0x129) run(1);
  run(20);
  assert(!init.result.ok);
  run(1);
  assert(init.result.ok);
  if (shift16) halve_wire(0, wire_len);
}

/* The datasheet: VGH - DDVDH stays below 8 V, DDVDH is 4.5 V to 6 V, VGH 10 V to 16 V and VGL
 * -16 V to -9 V, from the first moment of the step-up circuits on. */
static void check_ili9486_power(void) {
  static const float vci1[] = {3.6f, 3.1f, 3.0f, 2.9f, 2.8f, 2.7f, 2.6f, 2.5f};
  static const uint8_t vgh[] = {6, 6, 6, 5, 5, 5, 4, 4}, vgl[] = {5, 4, 3, 5, 4, 3, 4, 3};
  uint16_t power = sent_at(0xC1);
  float volts = vci1[wire[power + 2] & 7];
  uint8_t bt = wire[power + 1] & 7;
  assert(power < sent_at(0x11));
  assert(vgh[bt] * volts - 2 * volts < 8);
  assert(2 * volts >= 4.5f && 2 * volts <= 6);
  assert(vgh[bt] * volts >= 10 && vgh[bt] * volts <= 16);
  assert(vgl[bt] * volts >= 9 && vgl[bt] * volts <= 16);
}

static void check_ili9486_init(void) {
  for (uint8_t shift16 = 0; shift16 < 2; shift16++) {
    init_ili9486(shift16);
    check_ili9486_power();
    check_args(0xC1, 2, 0x44, 0x06);
    check_args(0x3A, 1, shift16 ? 0x55 : 0x66, shift16 ? 0x55 : 0x66);
    assert(wire[0] == 0x101 && pause_after(0x01) >= 120 && pause_after(0x11) >= 120);
    check_args(0xC5, 4, 0, 0);
    check_args(0x36, 1, 0x48, 0x48);
    check_args(0xB6, 3, 0x02, 0x3B);
    check_args(0xE0, 15, 0x0F, 0x00);
    check_args(0xE1, 15, 0x0F, 0x00);
  }
}

/* Compares one frame on the wire, from wire[at] on, with the canvas at x and y. */
static void check_frame(uint16_t at, uint16_t x, uint16_t y) {
  uint16_t right = x + WIDTH - 1, bottom = y + HEIGHT - 1;
  uint16_t frame[11 + BYTES] = {
      0x12A, x >> 8, x & 0xFF, right >> 8, right & 0xFF,
      0x12B, y >> 8, y & 0xFF, bottom >> 8, bottom & 0xFF, 0x12C};
  for (uint8_t i = 0; i < BYTES; i++) frame[11 + i] = i;
  assert(!memcmp(&wire[at], frame, sizeof frame));
}

static void check_flushes(void) {
  reset();
  for (uint8_t i = 0; i < BYTES; i++) pixels[i] = i;
  panio_ili9341_attach(&small);
  panio_ili9341_op_t whole = {0}, again = {0};
  start(ili9341_flush, &whole);
  start(ili9341_flush, &again);
  run(40);
  assert(whole.result.ok && again.result.ok && wire_len == 2 * (11 + BYTES));
  assert(wire_calls == 2 * (5 + 2));
  check_frame(0, 0, 0);
  check_frame(11 + BYTES, 0, 0);
}

static void check_ili9486_flushes(void) {
  reset();
  for (uint8_t i = 0; i < BYTES; i++) pixels[i] = i;
  large.shift16 = true;
  panio_ili9486_attach(&large);
  panio_ili9486_op_t top = {0}, band = {.x = 254, .y = 460};
  start(ili9486_flush_region, &band);
  start(ili9486_flush, &top);
  run(40);
  assert(top.result.ok && band.result.ok && wire_len == 2 * (2 * 11 + BYTES));
  assert(wire_calls == 2 * (5 + 3));
  halve_wire(2 * 11 + BYTES, 4 * 11 + BYTES);
  halve_wire(0, 2 * 11);
  check_frame(0, 254, 460);
  check_frame(11 + BYTES, 0, 0);
}

/* A column of the whole panel takes more transfers than a byte can count. */
static void check_ili9486_rgb666(void) {
  static uint8_t column[2 * 480];
  static const uint16_t colors[] = {0xF800, 0x07E0, 0x001F, 0xFFFF, 0x1234};
  static const uint8_t sent[][3] = {
      {0xF8, 0, 0}, {0, 0xFC, 0}, {0, 0, 0xF8}, {0xF8, 0xFC, 0xF8}, {0x10, 0x44, 0xA0}};
  reset();
  for (uint16_t y = 0; y < 480; y++) {
    column[2 * y] = (uint8_t)(colors[y % 5] >> 8);
    column[2 * y + 1] = (uint8_t)colors[y % 5];
  }
  large.canvas = (panio_canvas_t){column, 1, 480, false};
  large.shift16 = false;
  large.tx = row;
  panio_ili9486_attach(&large);
  panio_ili9486_op_t flush = {0};
  start(ili9486_flush, &flush);
  run(600);
  assert(flush.result.ok && wire_calls == 5 + 480 && wire_len == 11 + 3 * 480);
  for (uint16_t i = 0; i < 3 * 480; i++) assert(wire[11 + i] == sent[i / 3 % 5][i % 3]);
  large.canvas = (panio_canvas_t){pixels, WIDTH, HEIGHT, false};
}

static void check_regions(void) {
  static const int32_t outside[][2] = {{-1, 0}, {0, -1}, {318, 0}, {0, 461}, {65535, 0}, {65536, 0},
                                       {0, 65536}, {INT32_MAX, 0}, {0, INT32_MIN}};
  reset();
  panio_ili9486_attach(&large);
  for (uint8_t i = 0; i < sizeof outside / sizeof *outside; i++) {
    panio_ili9486_op_t op = {.x = outside[i][0], .y = outside[i][1]};
    start(ili9486_flush_region, &op);
    assert(!op.result.ok && op.result.error == PANIO_SYM_invalid_region);
  }
  panio_ili9486_op_t corner = {.x = 317, .y = 460};
  start(ili9486_flush_region, &corner);
  run(60);
  assert(corner.result.ok);
  wire_len = 0;
  small.canvas.width = 241;
  panio_ili9341_op_t wide = {0};
  start(ili9341_flush, &wide);
  assert(!wide.result.ok && wide.result.error == PANIO_SYM_invalid_region && !wire_len);
  small.canvas.width = WIDTH;
}

enum { PAPER_WIDTH = 10, PAPER_HEIGHT = 12, PAPER_BYTES = 2 * PAPER_HEIGHT };
static uint8_t ink[PAPER_WIDTH * 2], paper_tx[16];
static panio_ssd1680_t paper = {.canvas = {ink, PAPER_WIDTH, PAPER_HEIGHT, true}, .tx = paper_tx,
                                .freq_hz = 4000000, .sck = 18, .mosi = 19, .cs = LCD_CS,
                                .dc = LCD_DC, .rst = LCD_RST, .busy_pin = LCD_BUSY};
TASK(ssd1680_init, paper)
TASK(ssd1680_flush, paper)
TASK(ssd1680_sleep, paper)

static void check_paper_init(void) {
  reset();
  panio_ssd1680_attach(&paper);
  assert(spi[0].hz == 4000000 && spi[0].mode == 0);
  panio_ssd1680_op_t init = {0};
  start(ssd1680_init, &init);
  assert(!mock.levels[LCD_RST]);
  run(21);
  assert(mock.levels[LCD_RST] && wire_len == 1 && wire[0] == 0x112);
  mock.levels[LCD_BUSY] = true;
  run(100);
  assert(wire_len == 1);
  mock.levels[LCD_BUSY] = false;
  run(40);
  assert(init.result.ok);
  const uint16_t setup[] = {0x112, 0x101, 11, 0, 0, 0x111, 3, 0x144, 0, 1, 0x145, 0, 0, 11, 0,
                            0x13C, 5, 0x121, 0, 0x80, 0x118, 0x80};
  assert(wire_len == sizeof setup / sizeof *setup && !memcmp(wire, setup, sizeof setup));
  paper.canvas.height = 296;
  init = (panio_ssd1680_op_t){0};
  wire_len = 0;
  start(ssd1680_init, &init);
  run(60);
  assert(init.result.ok && wire[2] == 0x27 && wire[3] == 1 && wire[13] == 0x27 && wire[14] == 1);
  paper.canvas.height = 297;
  init = (panio_ssd1680_op_t){0};
  start(ssd1680_init, &init);
  assert(!init.result.ok && init.result.error == PANIO_SYM_invalid_region);
  paper.canvas.height = PAPER_HEIGHT;
}

static void set_ink(uint8_t x, uint8_t y) { ink[(y >> 3) * PAPER_WIDTH + x] |= (uint8_t)(1 << (y & 7)); }

static void check_paper_flush(void) {
  reset();
  panio_ssd1680_attach(&paper);
  memset(ink, 0, sizeof ink);
  set_ink(0, 0);
  set_ink(9, 0);
  set_ink(3, 7);
  set_ink(8, 11);
  panio_ssd1680_op_t flush = {0};
  mock.levels[LCD_BUSY] = true;
  start(ssd1680_flush, &flush);
  run(1000);
  assert(!wire_len);
  mock.levels[LCD_BUSY] = false;
  while (!wire_len || wire[wire_len - 1] != 0x120) run(1);
  mock.levels[LCD_BUSY] = true;
  run(2000);
  assert(!flush.result.ok && !flush.result.error);
  mock.levels[LCD_BUSY] = false;
  run(5);
  assert(flush.result.ok && !paper.busy);
  uint16_t frame[6 + PAPER_BYTES + 3] = {0x14E, 0, 0x14F, 0, 0, 0x124};
  for (uint8_t i = 0; i < PAPER_BYTES; i++) frame[6 + i] = 0xFF;
  frame[6 + 0] = 0x7F;
  frame[6 + 1] = 0xBF;
  frame[6 + 14] = 0xEF;
  frame[6 + 23] = 0x7F;
  frame[6 + PAPER_BYTES] = 0x122;
  frame[6 + PAPER_BYTES + 1] = 0xF7;
  frame[6 + PAPER_BYTES + 2] = 0x120;
  assert(wire_len == sizeof frame / sizeof *frame && !memcmp(wire, frame, sizeof frame));
}

static void check_paper_timeout(void) {
  reset();
  panio_ssd1680_attach(&paper);
  panio_ssd1680_op_t stuck = {0}, sleep = {0};
  start(ssd1680_flush, &stuck);
  while (!wire_len || wire[wire_len - 1] != 0x120) run(1);
  mock.levels[LCD_BUSY] = true;
  start(ssd1680_sleep, &sleep);
  run(4990);
  assert(!stuck.result.error);
  run(11);
  assert(!stuck.result.ok && stuck.result.error == PANIO_SYM_timeout);
  wire_len = 0;
  run(2000);
  assert(!sleep.result.error && !wire_len);
  mock.levels[LCD_BUSY] = false;
  run(10);
  assert(sleep.result.ok && wire_len == 2 && wire[0] == 0x110 && wire[1] == 1);
  mock.levels[LCD_BUSY] = true;
  stuck = (panio_ssd1680_op_t){0};
  start(ssd1680_flush, &stuck);
  run(5001);
  assert(stuck.result.error == PANIO_SYM_timeout && wire_len == 2 && !paper.busy);
}

#ifdef PANIO_RC522_SHARED_BUS
enum { CARD_BUS = 0 };
#else
enum { CARD_BUS = 1 };
#endif
static panio_rc522_t nfc = {.freq_hz = 4000000, .bus = CARD_BUS, .sck = 18, .mosi = 19, .miso = 16,
                            .cs = CARD_CS, .rst = 12};
TASK(rc522_init, nfc)
TASK(rc522_read_uid, nfc)

static void present(uint8_t a, uint8_t b, uint8_t c, uint8_t d) {
  const uint8_t uid[] = {a, b, c, d};
  memcpy(reader.uid, uid, sizeof uid);
  reader.present = true;
  reader.is_ready = false;
}

static panio_rc522_op_t scan(void) {
  panio_rc522_op_t op = {0};
  start(rc522_read_uid, &op);
  run(150);
  assert((op.card.ok || op.card.error) && !nfc.busy);
  return op;
}

static void init_reader(void) {
  reset();
  panio_rc522_attach(&nfc);
  assert(spi[CARD_BUS].hz == 4000000 && spi[CARD_BUS].mode == 0 && spi[CARD_BUS].miso == 16);
  panio_rc522_op_t init = {0};
  start(rc522_init, &init);
  assert(!mock.levels[12]);
  run(10);
  assert(mock.levels[12]);
  run(130);
  assert(init.result.ok);
}

static void check_reader(void) {
  init_reader();
  const uint8_t setup[][2] = {{0x2A, 0x8D}, {0x2B, 0x3E}, {0x2C, 0}, {0x2D, 30}, {0x15, 0x40},
                              {0x11, 0x3D}, {0x14, 0x83}};
  for (uint8_t i = 0; i < sizeof setup / 2; i++) assert(reader.regs[setup[i][0]] == setup[i][1]);
  assert(!scan().card.value.present);
  present(0xDE, 0xAD, 0xBE, 0xEF);
  for (uint8_t i = 0; i < 3; i++) {
    panio_rc522_op_t op = scan();
    assert(op.card.ok && op.card.value.present && op.card.value.uidLen == 4);
    assert(op.card.value.uid0 == 0xDE && op.card.value.uid1 == 0xAD);
    assert(op.card.value.uid2 == 0xBE && op.card.value.uid3 == 0xEF);
  }
  present(0x88, 0x04, 0xA1, 0xB2);
  panio_rc522_op_t longer = scan();
  assert(longer.card.value.uidLen == 3 && longer.card.value.uid0 == 0x04);
  assert(longer.card.value.uid2 == 0xB2 && longer.card.value.uid3 == 0);
  reader.garbled = true;
  panio_rc522_op_t garbled = scan();
  assert(garbled.card.ok && !garbled.card.value.present && !garbled.card.value.uid0);
  reader.garbled = false;
  reader.present = false;
  assert(!scan().card.value.present);
  reader.is_dead = true;
  assert(scan().card.error == PANIO_SYM_timeout);
}

/* Overflow, collision, parity and protocol errors and incomplete answers stand for no card. A
 * FIFO write at the wrong time and overheating are failures of the reader. */
static void check_bad_answers(void) {
  init_reader();
  for (uint16_t error = 0x01; error <= 0x80; error <<= 1) {
    bool is_fault = error >= 0x40;
    bool is_garbled = (error & 0x1B) != 0;
    present(1, 2, 3, 4);
    reader.request.errors = (uint8_t)error;
    panio_rc522_op_t request = scan();
    reader.request.errors = 0;
    present(1, 2, 3, 4);
    reader.select.errors = (uint8_t)error;
    panio_rc522_op_t select = scan();
    reader.select.errors = 0;
    assert(request.card.ok == !is_fault && select.card.ok == !is_fault);
    if (is_fault) assert(request.card.error == PANIO_SYM_sensor_error);
    if (is_fault) assert(select.card.error == PANIO_SYM_sensor_error);
    if (!is_fault) assert(request.card.value.present == !is_garbled);
    if (!is_fault) assert(select.card.value.present == !is_garbled);
  }
  for (uint8_t i = 0; i < 4; i++) {
    present(1, 2, 3, 4);
    reader.request.missing = i == 0;
    reader.request.bits = i == 1 ? 4 : 0;
    reader.select.missing = i == 2;
    reader.select.bits = i == 3 ? 4 : 0;
    panio_rc522_op_t op = scan();
    assert(op.card.ok && !op.card.value.present);
  }
}

static void check_unwired_reader(void) {
  for (uint8_t high = 0; high < 2; high++) {
    reset();
    panio_rc522_attach(&nfc);
    reader.is_unwired = true;
    reader.stuck = high ? 0xFF : 0;
    panio_rc522_op_t init = {0};
    start(rc522_init, &init);
    run(200);
    assert(!init.result.ok && init.result.error == PANIO_SYM_timeout && !nfc.busy);
  }
}

/* A display and a card reader start at once; on a shared bus they take turns. */
static void check_shared_bus(void) {
  init_reader();
  present(1, 2, 3, 4);
  if (CARD_BUS != 0) panio_ili9341_attach(&small);
  for (uint8_t i = 0; i < BYTES; i++) pixels[i] = i;
  panio_ili9341_op_t flush = {0};
  panio_rc522_op_t first = {0}, second = {0};
  start(rc522_read_uid, &first);
  start(ili9341_flush, &flush);
  start(rc522_read_uid, &second);
  run(300);
  assert(flush.result.ok && first.card.value.uid3 == 4 && second.card.value.uid3 == 4);
  assert(wire_len == 11 + BYTES);
  check_frame(0, 0, 0);
}

int main(void) {
  check_6axis();
  check_overlapping_operations();
  check_9axis();
  check_invalid_field();
  check_touch();
  check_gy85();
  check_bmp085();
  check_invalid_calibration();
  check_damaged_bmp085();
  check_ili9341_init();
  check_ili9486_init();
  check_flushes();
  check_ili9486_flushes();
  check_ili9486_rgb666();
  check_regions();
  check_paper_init();
  check_paper_flush();
  check_paper_timeout();
  check_reader();
  check_bad_answers();
  check_unwired_reader();
  check_shared_bus();
  return 0;
}
`;

function run(cmd: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { cwd: ROOT, timeout: 15_000 });
  expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
  return stdout.toString();
}

async function source(dir: string, extra = ""): Promise<string> {
  const file = join(dir, "drivers.c");
  await Bun.write(file, [TYPES, HARNESS, SENSORS, DISPLAYS, extra].join("\n"));
  return file;
}

const SHARED_SPI = ["ILI9341", "ILI9486", "SSD1680", "RC522"].map(
  (name) => `-DPANIO_${name}_SHARED_BUS`,
);

test.each([
  ["separate SPI buses", []],
  ["a shared SPI bus", SHARED_SPI],
])(
  "C11 touch, IMU, GY-85, display and RC522 tasks under ASan and UBSan with %s",
  async (_, defines) => {
    const dir = await mkdtemp(join(tmpdir(), "panio-wave2a-"));
    try {
      const binary = join(dir, "drivers");
      run([
        "cc",
        ...FLAGS,
        ...defines,
        "-O1",
        "-g",
        "-fsanitize=address,undefined",
        "-fno-sanitize-recover=all",
        await source(dir),
        "runtime/rt/panio_rt.c",
        "test/runtime/mock_hal.c",
        "-o",
        binary,
      ]);
      run([binary]);
    } finally {
      await rm(dir, { recursive: true });
    }
  },
  30_000,
);

/** Bytes on ATmega328P: devices without the buffers they point to, operations in a task's frame. */
const AVR_SRAM = {
  adxl345_op: 32,
  bmp085: 25,
  bmp085_op: 27,
  canvas: 7,
  ft6336u_op: 34,
  ili9341: 23,
  ili9341_op: 16,
  ili9486: 31,
  ili9486_op: 24,
  itg3205_op: 38,
  mpu6axis_op: 56,
  mpu9axis: 6,
  mpu9axis_op: 76,
  qmc5883l_op: 33,
  rc522: 23,
  rc522_op: 22,
  regs: 3,
  regs_init_op: 14,
  regs_op: 12,
  ssd1680: 26,
  ssd1680_op: 15,
};

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;
test.skipIf(!avr)(
  "ATmega328P compiles every driver, keeps its tables in flash and its SRAM small",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "panio-avr-wave2a-"));
    try {
      const tool = join(avr ?? "", "bin", "avr-");
      const object = join(dir, "drivers.o");
      const names = [...TYPES.matchAll(/\bpanio_(\w+)_t;/gu)].map(([, name]) => name);
      const sizes = names.map((name) => `panio_${name}_t size_${name};`).join("\n");
      const file = await source(dir, sizes);
      run([`${tool}gcc`, "-mmcu=atmega328p", ...FLAGS, "-Os", "-c", file, "-o", object]);
      const symbols = run([`${tool}nm`, "-S", "-t", "d", object]);
      const measured = [...symbols.matchAll(/(\d+) [BC] size_(\w+)$/gmu)];
      const sram = Object.fromEntries(measured.map(([, bytes, name]) => [name, Number(bytes)]));
      console.log("AVR SRAM (bytes)", sram);
      expect(sram).toEqual(AVR_SRAM);
      const tables = run([`${tool}objdump`, "-t", object]);
      const placed = [...tables.matchAll(/(\S+)\s\S+ (PANIO_\w+|script\.\d+)$/gmu)];
      expect(placed.length).toBeGreaterThan(15);
      expect(new Set(placed.map(([, section]) => section))).toEqual(new Set([".progmem.data"]));
    } finally {
      await rm(dir, { recursive: true });
    }
  },
  30_000,
);
