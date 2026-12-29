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
  PANIO_SYM_wrong_chip_id, PANIO_SYM_invalid_time, PANIO_SYM_invalid_address, PANIO_SYM_overrun,
  PANIO_SYM_buffer_overflow, PANIO_SYM_sensor_error
};

typedef struct { bool ok; uint8_t error; } status_t;
#define TRANSFER panio_err_t err; uint8_t step, retries

typedef struct { uint8_t *data; int16_t width, height; bool mono1; } panio_canvas_t;
typedef struct {
  panio_canvas_t canvas;
  uint32_t freq_hz;
  uint8_t args[4], x_offset, y_offset, command, bus, sck, mosi, cs, dc, rst;
  bool bgr, busy;
} panio_st7735s_t;
typedef struct {
  const uint8_t *data;
  uint16_t len, step;
  panio_err_t err;
  status_t result;
  uint8_t cursor, phase, settle_ms, retries, left;
} panio_st7735s_op_t;

typedef struct {
  uint8_t *rows, *tx;
  uint32_t freq_hz;
  uint8_t cascaded, intensity, bus, sck, mosi, cs;
  bool shutdown, busy;
} panio_max7219_t;
typedef struct { TRANSFER; uint8_t value; bool on; status_t result; } panio_max7219_op_t;

typedef struct {
  uint32_t freq_hz;
  uint16_t threshold;
  uint8_t bus, sck, mosi, miso, cs, irq;
  bool irq_enabled, busy;
} panio_xpt2046_t;
typedef struct {
  TRANSFER;
  uint8_t tx[3], rx[3];
  uint16_t samples[8];
  struct {
    bool ok;
    uint8_t error;
    struct { uint16_t rawX, rawY, pressure; bool touched; } value;
  } result;
} panio_xpt2046_op_t;

typedef struct { uint8_t bus, address; bool busy; } panio_ds1307_t;
typedef struct {
  TRANSFER;
  uint8_t tx[9], rx[7];
  struct { uint16_t year; uint8_t month, day, hours, minutes, seconds; } time;
  status_t result;
  struct {
    bool ok;
    uint8_t error;
    struct { uint16_t year; uint8_t month, day, hours, minutes, seconds; bool halted; } value;
  } reading;
} panio_ds1307_op_t;
typedef struct {
  TRANSFER;
  const uint8_t *tx;
  uint8_t *rx;
  uint16_t len, done;
  uint8_t offset, buf[9];
  bool tx_flash;
  status_t result;
} panio_ds1307_ram_op_t;

typedef struct { uint8_t bus, address; } panio_bm8563_t;
typedef struct {
  TRANSFER;
  uint8_t tx[8], rx[7];
  struct { uint16_t year; uint8_t month, day, hour, minute, second; } time;
  status_t result;
  struct {
    bool ok;
    uint8_t error;
    struct {
      uint16_t year;
      uint8_t month, day, dayOfWeek, hour, minute, second;
      bool voltageLow;
    } value;
  } reading;
} panio_bm8563_op_t;

/* buf has room for the two address bytes and buf_cap more. */
typedef struct { uint8_t *buf; uint16_t buf_cap; uint8_t bus, address; bool busy; } panio_at24c32_t;
typedef struct {
  TRANSFER;
  const uint8_t *tx;
  uint8_t *rx;
  uint16_t address, len, done;
  uint8_t head[2], polls, value;
  bool tx_flash;
  status_t result;
  struct { bool ok; uint8_t error, value; } byte;
} panio_at24c32_op_t;

typedef struct { uint8_t bus, address; bool ready, busy; } panio_mmc5603_t;
typedef struct {
  TRANSFER;
  uint8_t tx[2], rx[9], polls;
  struct { bool ok; uint8_t error; struct { float xUt, yUt, zUt; } value; } result;
} panio_mmc5603_op_t;
typedef struct { uint8_t bus, address; bool ready, busy; } panio_mlx90393_t;
typedef struct {
  TRANSFER;
  uint8_t tx[4], rx[9];
  struct { bool ok; uint8_t error; struct { float xUt, yUt, zUt, tempC; } value; } result;
} panio_mlx90393_op_t;

typedef struct { uint8_t data, clock, latch; bool lsb_first; } panio_shift_out_t;
typedef struct { uint8_t data, clock, load; bool lsb_first; } panio_shift_in_t;

/* For the snippets of bus.c around panio_dev_load. */
typedef struct {
  uint8_t *tx_buf, *rx_buf;
  uint16_t buf_cap;
  uint8_t bus, address;
  bool busy;
} panio_i2c_dev_t;
typedef struct {
  TRANSFER;
  const uint8_t *tx;
  uint8_t *rx;
  uint16_t tx_len, rx_len;
  bool tx_flash;
  status_t result;
} panio_i2c_dev_op_t;
typedef struct {
  TRANSFER;
  uint8_t tx[2], reg, value;
  status_t result;
  struct { bool ok; uint8_t error, value; } byte;
} panio_i2c_reg_op_t;
typedef struct {
  uint8_t *tx_buf, *rx_buf;
  uint32_t freq_hz;
  uint16_t buf_cap;
  uint8_t bus, sck, mosi, miso, cs, mode;
  bool busy;
} panio_spi_dev_t;
typedef struct {
  TRANSFER;
  const uint8_t *tx;
  uint8_t *rx;
  uint16_t len;
  bool tx_flash;
  status_t result;
} panio_spi_dev_op_t;
`;

const WAVE_1 = [
  "st7735s",
  "max7219",
  "xpt2046",
  "ds1307",
  "bm8563",
  "at24c32",
  "mmc5603",
  "mlx90393",
  "shift",
];

const HARNESS = String.raw`
static panio_rt_t rt;

enum { EEPROM_SIZE = 4096, WIRE_SIZE = 1024 };

#ifndef __AVR__
/* Flash reads arrive inverted, so that a plain memcpy from flash shows on the wire. */
static void read_flash(uint8_t *to, const uint8_t *from, size_t size) {
  for (size_t i = 0; i < size; i++) to[i] = (uint8_t)~from[i];
}
#undef PANIO_READ_FLASH
#define PANIO_READ_FLASH read_flash
#endif

/* ---- I2C: an EEPROM at 0x50, byte registers everywhere else ---- */

static struct {
  uint8_t bytes[EEPROM_SIZE];
  uint16_t pointer;
  uint32_t busy_until, write_ms;
} eeprom;
static uint8_t registers[256];
static uint8_t i2c_busy;

static panio_err_t access_eeprom(const uint8_t *tx, uint16_t n, uint16_t len) {
  if (mock.now_ms < eeprom.busy_until) return PANIO_ERR_NACK;
  if (n >= 2) eeprom.pointer = (uint16_t)((tx[0] << 8 | tx[1]) % EEPROM_SIZE);
  for (uint16_t i = 2; i < n; i++) {
    eeprom.bytes[eeprom.pointer] = tx[i];
    eeprom.pointer = (eeprom.pointer & ~31u) | ((eeprom.pointer + 1) & 31u);
  }
  if (n > 2) eeprom.busy_until = mock.now_ms + eeprom.write_ms;
  for (uint16_t i = 0; i < len; i++) {
    mock.i2c_reply[i] = eeprom.bytes[eeprom.pointer];
    eeprom.pointer = (eeprom.pointer + 1) % EEPROM_SIZE;
  }
  return PANIO_OK;
}

static panio_err_t transfer(uint8_t bus, uint8_t address, const uint8_t *tx, uint16_t n,
                            uint8_t *rx, uint16_t len, uint8_t task, panio_err_t *err) {
  assert(n != 0 && n <= 34 && len <= 32);
  if (i2c_busy) {
    i2c_busy--;
    return PANIO_ERR_BUSY;
  }
  panio_err_t outcome = mock.i2c_result;
  if (address == 0x50) {
    if (outcome == PANIO_OK) mock.i2c_result = access_eeprom(tx, n, len);
  } else if (address == 0x0C) {
    if (tx[0] == 0xF0) assert(len == 0);
    else if (tx[0] == 0x4F) assert(len == 9);
    else assert(len == 1);
    memcpy(mock.i2c_reply, &registers[tx[0]], len);
  } else {
    for (uint16_t i = 1; i < n; i++) registers[(uint8_t)(tx[0] + i - 1)] = tx[i];
    for (uint16_t i = 0; i < len; i++) mock.i2c_reply[i] = registers[(uint8_t)(tx[0] + i)];
  }
  panio_err_t status = panio_hal_i2c_write_read_async(bus, address, tx, n, rx, len, task, err);
  mock.i2c_result = outcome;
  return status;
}

/* ---- SPI: a bus has one configuration at a time and is busy until its transfer completes ---- */

enum { LCD_CS = 17, LCD_DC = 20, LCD_RST = 21, LED_CS = 13, TOUCH_CS = 14, TOUCH_IRQ = 15 };
enum { COMMAND = 0x100, MODULES = 2 };
static struct { uint32_t busy_until, hz; uint8_t cs, miso; } spi[2];
static panio_err_t spi_fault;
static uint16_t wire[WIRE_SIZE], wire_len, wire_calls;
static uint32_t wire_ms[WIRE_SIZE];

static struct { uint8_t shift[2 * MODULES], registers[MODULES][16]; uint16_t transfers; } matrix;
static struct {
  uint16_t x[3], y[3], z1, z2;
  uint8_t commands[32], count, samples;
  bool pressed, irq_disabled;
} touch;

static void drive_irq(void) {
  mock.levels[TOUCH_IRQ] = !touch.pressed || touch.irq_disabled;
}

static panio_err_t configure_spi(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck, uint8_t cs,
                                 uint32_t hz, uint8_t mode) {
  assert(mode == 0);
  if (mock.now_ms < spi[bus].busy_until) return PANIO_ERR_BUSY;
  spi[bus].cs = cs;
  spi[bus].hz = hz;
  spi[bus].miso = miso;
  return panio_hal_spi_configure(bus, mosi, miso, sck, cs, hz, mode);
}

/* The chain latches what it holds when cs rises after the transfer. */
static void write_matrix(const uint8_t *tx, size_t len) {
  for (size_t i = 0; i < len; i++) {
    memmove(matrix.shift, matrix.shift + 1, sizeof matrix.shift - 1);
    matrix.shift[sizeof matrix.shift - 1] = tx[i];
  }
  for (uint8_t module = 0; module < MODULES; module++) {
    const uint8_t *held = &matrix.shift[2 * (MODULES - 1 - module)];
    matrix.registers[module][held[0] & 0x0F] = held[1];
  }
  matrix.transfers++;
}

static void convert_touch(uint8_t command, uint8_t *rx) {
  uint16_t value = 0;
  uint8_t sample = touch.samples++ % 3;
  switch (command >> 4) {
    case 0xB:
      value = touch.z1;
      touch.samples = 0;
      break;
    case 0xC:
      value = touch.z2;
      touch.samples = 0;
      break;
    case 0xD:
      value = touch.x[sample];
      break;
    case 0x9:
      value = touch.y[sample];
      break;
    default:
      assert(false);
  }
  touch.commands[touch.count++ % sizeof touch.commands] = command;
  touch.irq_disabled = (command & 1) != 0;
  drive_irq();
  rx[0] = 0xFF;
  rx[1] = 0x80 | (uint8_t)(value >> 5);
  rx[2] = (uint8_t)(value << 3) | 7;
}

static void write_lcd(const uint8_t *tx, size_t len) {
  wire_calls++;
  for (size_t i = 0; i < len; i++) {
    wire_ms[wire_len] = mock.now_ms;
    wire[wire_len++] = mock.levels[LCD_DC] ? tx[i] : COMMAND | tx[i];
  }
}

static panio_err_t transfer_spi(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                uint8_t task, panio_err_t *err) {
  if (mock.now_ms < spi[bus].busy_until) return PANIO_ERR_BUSY;
  if (spi_fault != PANIO_OK) return spi_fault;
  spi[bus].busy_until = mock.now_ms + 1;
  mock.spi_tx.len = 0;
  panio_err_t status = rx == NULL ? panio_hal_spi_write_async(bus, tx, len, task, err)
                                  : panio_hal_spi_transfer_async(bus, tx, rx, len, task, err);
  if (spi[bus].cs == LCD_CS) {
    assert(rx == NULL && spi[bus].hz == 15000000);
    write_lcd(tx, len);
  } else if (spi[bus].cs == LED_CS) {
    assert(rx == NULL && spi[bus].hz == 10000000);
    write_matrix(tx, len);
  } else {
    assert(spi[bus].cs == TOUCH_CS && spi[bus].hz == 2000000 && spi[bus].miso == 16);
    assert(rx != NULL && len == 3 && tx[1] == 0 && tx[2] == 0);
    convert_touch(tx[0], rx);
  }
  return status;
}

/* ---- GPIO: chains of two 74HC595 and of two 74HC165 ---- */

enum { OUT_DATA = 2, OUT_CLOCK = 3, OUT_LATCH = 4, IN_DATA = 6, IN_CLOCK = 7, IN_LOAD = 8 };
static struct { uint16_t shift, outputs, inputs, held; uint8_t clocks, latches; } chain;

static void write_pin(uint8_t pin, bool level) {
  bool rises = level && !mock.levels[pin];
  panio_hal_gpio_write(pin, level);
  if (pin == OUT_CLOCK && rises) {
    chain.shift = (uint16_t)(chain.shift << 1) | mock.levels[OUT_DATA];
    chain.clocks++;
  } else if (pin == OUT_LATCH && rises) {
    chain.outputs = chain.shift;
    chain.latches++;
  } else if (pin == IN_LOAD && !level) {
    chain.held = chain.inputs;
  } else if (pin == IN_CLOCK && rises && mock.levels[IN_LOAD]) {
    chain.held = (uint16_t)(chain.held << 1);
  }
  if (pin == IN_LOAD || pin == IN_CLOCK) mock.levels[IN_DATA] = chain.held >> 15;
}

#define panio_hal_spi_configure configure_spi
#define panio_hal_spi_transfer_async transfer_spi
#define panio_hal_spi_write_async(bus, tx, len, task, err) \
  transfer_spi(bus, tx, NULL, len, task, err)
#define panio_hal_gpio_write write_pin
#define panio_hal_i2c_write_read_async transfer
#define panio_hal_i2c_write_async(bus, addr, tx, n, task, err) \
  transfer(bus, addr, tx, n, NULL, 0, task, err)

/* bus.c is here for panio_dev_load only. */
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-function"
#include "i2c.c"
#include "bus.c"
#pragma GCC diagnostic pop
${WAVE_1.map((name) => `#include "${name}.c"`).join("\n")}

static void reset(void) {
  mock_reset(0);
  panio_rt_init(&rt);
  memset(&eeprom, 0, sizeof eeprom);
  memset(registers, 0, sizeof registers);
  memset(spi, 0, sizeof spi);
  memset(&matrix, 0, sizeof matrix);
  memset(&touch, 0, sizeof touch);
  memset(&chain, 0, sizeof chain);
  spi_fault = PANIO_OK;
  eeprom.write_ms = 5;
  i2c_busy = 0;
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
#define CLOSE(actual, expected) assert(fabsf((actual) - (expected)) < 0.001f)
#define SENT(...) do { \
  const uint8_t bytes[] = {__VA_ARGS__}; \
  assert(mock.i2c_tx.len == sizeof bytes); \
  assert(memcmp(mock.i2c_tx.bytes, bytes, sizeof bytes) == 0); \
  mock.i2c_tx.len = 0; \
} while (0)
#define HOLD(first, ...) do { \
  const uint8_t bytes[] = {__VA_ARGS__}; \
  memcpy(&registers[first], bytes, sizeof bytes); \
} while (0)
`;

const SPI_CHECKS = String.raw`
enum { LCD_WIDTH = 3, LCD_HEIGHT = 20, LCD_BYTES = LCD_WIDTH * LCD_HEIGHT * 2 };
static uint8_t lcd_pixels[LCD_BYTES];
static panio_st7735s_t lcd = {.canvas = {lcd_pixels, LCD_WIDTH, LCD_HEIGHT, false},
                              .freq_hz = 15000000, .sck = 18, .mosi = 19, .cs = LCD_CS,
                              .dc = LCD_DC, .rst = LCD_RST, .x_offset = 2, .y_offset = 1};
TASK(st7735s_init, lcd)
TASK(st7735s_flush, lcd)

static uint16_t sent_at(uint8_t command) {
  for (uint16_t i = 0; i < wire_len; i++) {
    if (wire[i] == (COMMAND | command)) return i;
  }
  assert(false);
  return 0;
}

static void check_args(uint8_t command, uint8_t count, uint8_t last) {
  uint16_t at = sent_at(command);
  for (uint8_t i = 1; i <= count; i++) assert(wire[at + i] < COMMAND);
  assert(wire[at + count] == last && wire[at + count + 1] >= COMMAND);
}

static uint32_t pause_after(uint8_t command) {
  uint16_t at = sent_at(command);
  return wire_ms[at + 1] - wire_ms[at];
}

static void check_lcd_init(void) {
  reset();
  panio_st7735s_attach(&lcd);
  assert(spi[0].cs == LCD_CS && spi[0].miso == PANIO_PIN_NONE);
  panio_st7735s_op_t init = {0};
  mock.levels[LCD_RST] = true;
  start(st7735s_init, &init);
  assert(!mock.levels[LCD_RST]);
  run(10);
  assert(mock.levels[LCD_RST] && !wire_len);
  while (!wire_len || wire[wire_len - 1] != 0x129) run(1);
  run(99);
  assert(!init.result.ok);
  run(5);
  assert(init.result.ok);
  assert(wire[0] == 0x101 && wire[1] == 0x111 && wire[2] == 0x1B1);
  assert(pause_after(0x01) >= 150 && pause_after(0x11) >= 120 && pause_after(0x13) >= 10);
  check_args(0xB1, 3, 0x2D);
  check_args(0xB3, 6, 0x2D);
  check_args(0xC0, 3, 0x84);
  check_args(0xC4, 2, 0xEE);
  check_args(0x36, 1, 0xC0);
  check_args(0x3A, 1, 0x05);
  check_args(0xE0, 16, 0x10);
  check_args(0xE1, 16, 0x10);
  wire_len = 0;
  lcd.bgr = true;
  init = (panio_st7735s_op_t){0};
  start(st7735s_init, &init);
  run(600);
  assert(init.result.ok);
  check_args(0x36, 1, 0xC8);
  lcd.bgr = false;
}

static void check_lcd_flush(void) {
  reset();
  panio_st7735s_attach(&lcd);
  for (uint8_t i = 0; i < LCD_BYTES; i++) lcd_pixels[i] = i;
  panio_st7735s_op_t flush = {0}, again = {0}, lost = {0};
  start(st7735s_flush, &flush);
  start(st7735s_flush, &again);
  run(30);
  assert(flush.result.ok && again.result.ok);
  uint16_t frame[11 + LCD_BYTES] = {0x12A, 0, 2, 0, 2 + LCD_WIDTH - 1,
                                    0x12B, 0, 1, 0, 1 + LCD_HEIGHT - 1, 0x12C};
  for (uint8_t i = 0; i < LCD_BYTES; i++) frame[11 + i] = i;
  assert(wire_len == 2 * (11 + LCD_BYTES) && wire_calls == 2 * 7);
  assert(!memcmp(wire, frame, sizeof frame));
  assert(!memcmp(&wire[11 + LCD_BYTES], frame, sizeof frame));
  spi_fault = PANIO_ERR_OVERRUN;
  start(st7735s_flush, &lost);
  assert(lost.result.error == PANIO_SYM_overrun && !lcd.busy);
}

/* Exercise more than 255 steps independently of the TypeScript panel bounds. */
static void check_lcd_long_flush(void) {
#ifndef __AVR__
  reset();
  uint8_t pixels[2 * 4096] = {0};
  panio_canvas_t saved = lcd.canvas;
  lcd.canvas = (panio_canvas_t){pixels, 1, 4096, false};
  panio_st7735s_attach(&lcd);
  panio_st7735s_op_t flush = {0};
  start(st7735s_flush, &flush);
  for (uint16_t ms = 0; ms < 300; ms++) {
    wire_len = 0;
    run(1);
  }
  assert(flush.result.ok && wire_calls == 5 + 256);
  lcd.canvas = saved;
#endif
}

static uint8_t led_rows[8 * MODULES], led_tx[2 * MODULES];
static panio_max7219_t leds = {.rows = led_rows, .tx = led_tx, .freq_hz = 10000000,
                               .cascaded = MODULES, .intensity = 4, .sck = 18, .mosi = 19,
                               .cs = LED_CS};
TASK(max7219_init, leds)
TASK(max7219_flush, leds)
TASK(max7219_set_intensity, leds)
TASK(max7219_set_shutdown, leds)

static void check_matrix_pair(panio_poll_fn_t setter, uint8_t reg, uint8_t first, uint8_t second) {
  reset();
  assert(panio_max7219_attach(&leds) == PANIO_OK);
  panio_max7219_op_t a = {.value = first, .on = !first};
  panio_max7219_op_t b = {.value = second, .on = !second};
  spi[0].busy_until = 1;
  start(setter, &a);
  start(setter, &b);
  run(1);
  assert(matrix.transfers == 1 && matrix.registers[0][reg] == first);
  run(2);
  assert(a.result.ok && b.result.ok && matrix.transfers == 2 && matrix.registers[0][reg] == second);
}

static void check_matrix(void) {
  reset();
  assert(panio_max7219_attach(&leds) == PANIO_OK);
  memset(matrix.registers, 0xFF, sizeof matrix.registers);
  panio_max7219_op_t init = {0}, flush = {0}, dim = {.value = 99}, off = {.on = true}, on = {0};
  start(max7219_init, &init);
  run(11);
  assert(!init.result.ok && matrix.registers[0][0x0C] == 0xFF);
  run(2);
  assert(init.result.ok && matrix.transfers == 13);
  for (uint8_t module = 0; module < MODULES; module++) {
    const uint8_t *held = matrix.registers[module];
    assert(!held[0x0F] && held[0x0B] == 7 && !held[0x09] && held[0x0A] == 4 && held[0x0C] == 1);
    for (uint8_t row = 1; row <= 8; row++) assert(!held[row]);
  }
  panio_max7219_set_row(&leds, 1, 7, 0xA5);
  panio_max7219_set_row(&leds, 2, 0, 0xFF);
  panio_max7219_set_row(&leds, 0, 8, 0xFF);
  panio_max7219_set_pixel(&leds, 0, 0, true);
  panio_max7219_set_pixel(&leds, 15, 2, true);
  panio_max7219_set_pixel(&leds, 8, 7, false);
  panio_max7219_set_pixel(&leds, 16, 0, true);
  panio_max7219_set_pixel(&leds, -1, 0, true);
  panio_max7219_set_pixel(&leds, 0, 8, true);
  start(max7219_flush, &flush);
  start(max7219_set_intensity, &dim);
  start(max7219_set_shutdown, &off);
  run(20);
  assert(flush.result.ok && dim.result.ok && off.result.ok && matrix.transfers == 13 + 10);
  assert(matrix.registers[0][1] == 0x80 && matrix.registers[1][3] == 0x01);
  assert(matrix.registers[1][8] == 0x25 && !matrix.registers[0][8] && !matrix.registers[1][1]);
  assert(matrix.registers[1][0x0A] == 15 && !matrix.registers[0][0x0C]);
  start(max7219_set_shutdown, &on);
  run(2);
  assert(matrix.registers[1][0x0C] == 1);
  panio_max7219_clear(&leds);
  flush = (panio_max7219_op_t){0};
  start(max7219_flush, &flush);
  run(10);
  assert(flush.result.ok && !matrix.registers[0][1] && !matrix.registers[1][8]);
}

static panio_xpt2046_t panel = {.freq_hz = 2000000, .threshold = 400, .sck = 18, .mosi = 19,
                                .miso = 16, .cs = TOUCH_CS, .irq = TOUCH_IRQ};
TASK(xpt2046_read, panel)

static panio_xpt2046_op_t sense(void) {
  panio_xpt2046_op_t op = {0};
  start(xpt2046_read, &op);
  run(9);
  assert(op.result.ok && !panel.busy);
  return op;
}

static void press(uint16_t z1, uint16_t z2) {
  touch.x[0] = 4095, touch.x[1] = 1000, touch.x[2] = 1010;
  touch.y[0] = 2990, touch.y[1] = 0, touch.y[2] = 3000;
  touch.z1 = z1;
  touch.z2 = z2;
  touch.pressed = true;
  drive_irq();
}

static void check_touch(void) {
  reset();
  panel.irq_enabled = false;
  panio_xpt2046_attach(&panel);
  press(600, 3000);
  panio_xpt2046_op_t op = sense();
  assert(op.result.value.touched && op.result.value.pressure == 1695);
  assert(op.result.value.rawX == 1010 && op.result.value.rawY == 2990);
  const uint8_t sent[] = {0xB1, 0xC1, 0xD0, 0xD0, 0xD0, 0x90, 0x90, 0x90};
  assert(touch.count == sizeof sent && !memcmp(touch.commands, sent, sizeof sent));
  assert(!mock.levels[TOUCH_IRQ]);
  press(100, 3796);
  op = sense();
  assert(!op.result.value.touched && op.result.value.pressure == 399 && !op.result.value.rawX);
  press(101, 3796);
  assert(sense().result.value.touched);
  touch.pressed = false;
  drive_irq();
  touch.count = 0;
  op = sense();
  assert(!op.result.value.touched && !op.result.value.pressure && !touch.count);
}

/* A read that fails between Z1 and Y leaves PENIRQ disabled, and the pin high. */
static void check_touch_recovery(void) {
  reset();
  panel.irq_enabled = true;
  panio_xpt2046_attach(&panel);
  press(600, 3000);
  panio_xpt2046_op_t lost = {0}, first = {0}, second = {0};
  start(xpt2046_read, &lost);
  run(1);
  spi_fault = PANIO_ERR_TIMEOUT;
  run(1);
  assert(lost.result.error == PANIO_SYM_timeout && !panel.busy && mock.levels[TOUCH_IRQ]);
  spi_fault = PANIO_OK;
  start(xpt2046_read, &first);
  start(xpt2046_read, &second);
  run(20);
  assert(first.result.value.touched && second.result.value.touched);
}

/* On a shared bus every transfer brings its own configuration, which transfer_spi asserts. */
static void check_shared_spi(void) {
#ifdef PANIO_ST7735S_SHARED_BUS
  reset();
  panel.irq_enabled = false;
  panio_xpt2046_attach(&panel);
  panio_max7219_attach(&leds);
  panio_st7735s_attach(&lcd);
  press(600, 3000);
  led_rows[0] = 0x3C;
  panio_st7735s_op_t draw = {0};
  panio_max7219_op_t flush = {0};
  panio_xpt2046_op_t read = {0};
  start(st7735s_flush, &draw);
  start(max7219_flush, &flush);
  start(xpt2046_read, &read);
  run(100);
  assert(draw.result.ok && flush.result.ok && read.result.ok && read.result.value.touched);
  assert(wire_len == 11 + LCD_BYTES && matrix.registers[0][1] == 0x3C);
#endif
}
`;

const I2C_CHECKS = String.raw`
static panio_ds1307_t rtc = {.address = 0x68};
TASK(ds1307_read, rtc)
TASK(ds1307_set, rtc)
TASK(ds1307_read_ram, rtc)
TASK(ds1307_write_ram, rtc)

static void check_rtc(void) {
  reset();
  HOLD(0, 0xD9, 0x58, 0x23, 0x02, 0x29, 0x02, 0x24, 0x13);
  panio_ds1307_op_t read = {0}, noon = {0}, lost = {0};
  i2c_busy = 2;
  start(ds1307_read, &read);
  run(3);
  SENT(0x00);
  assert(read.reading.ok && mock.i2c_addr == 0x68 && read.reading.value.halted);
  assert(read.reading.value.year == 2024 && read.reading.value.month == 2);
  assert(read.reading.value.day == 29 && read.reading.value.hours == 23);
  assert(read.reading.value.minutes == 58 && read.reading.value.seconds == 59);
  HOLD(0, 0x00, 0x00, 0x72);
  start(ds1307_read, &noon);
  run(1);
  assert(noon.reading.ok && !noon.reading.value.halted && noon.reading.value.hours == 12);
  mock.i2c_tx.len = 0;
  panio_ds1307_op_t set = {.time = {2026, 12, 28, 13, 45, 9}};
  start(ds1307_set, &set);
  run(1);
  SENT(0x00, 0x09, 0x45, 0x13, 0x02, 0x28, 0x12, 0x26, 0x00);
  assert(set.result.ok && registers[7] == 0);
  mock.i2c_result = PANIO_ERR_NACK;
  start(ds1307_read, &lost);
  run(1);
  assert(!lost.reading.ok && lost.reading.error == PANIO_SYM_nack);
}

static void check_rtc_dates(void) {
  reset();
  panio_ds1307_op_t bad[] = {
      {.time = {.year = 2100, .month = 1, .day = 1}}, {.time = {.year = 1999, .month = 1, .day = 1}},
      {.time = {.year = 2025, .month = 2, .day = 29}}, {.time = {.year = 2025, .month = 13, .day = 1}},
      {.time = {.year = 2025, .month = 4, .day = 31}}, {.time = {.year = 2025, .month = 1, .day = 0}},
      {.time = {.year = 2025, .month = 1, .day = 1, .hours = 24}},
      {.time = {.year = 2025, .month = 1, .day = 1, .seconds = 60}},
  };
  for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
    start(ds1307_set, &bad[i]);
    assert(bad[i].result.error == PANIO_SYM_invalid_time);
  }
  assert(!mock.i2c_tx.len);
}

static void check_nvram(void) {
  reset();
  static const uint8_t table[] PANIO_PROGMEM = {0x01, 0x82, 0xFF};
  uint8_t out[20], in[20] = {0};
  for (uint8_t i = 0; i < sizeof out; i++) out[i] = 0x40 + i;
  panio_ds1307_ram_op_t write = {.offset = 36, .tx = out, .len = sizeof out};
  panio_ds1307_ram_op_t read = {.offset = 36, .rx = in, .len = sizeof in};
  panio_ds1307_ram_op_t flash = {.tx = table, .len = sizeof table, .tx_flash = true};
  panio_ds1307_ram_op_t past = {.offset = 37, .rx = in, .len = sizeof in};
  panio_ds1307_ram_op_t none = {.offset = 56, .tx = out}, lost = {.rx = in, .len = 9};
  start(ds1307_write_ram, &write);
  run(3);
  assert(write.result.ok && registers[0x08 + 36] == 0x40 && registers[0x3F] == 0x40 + 19);
  assert(!registers[0x08 + 35] && !registers[0x40]);
  start(ds1307_read_ram, &read);
  run(3);
  assert(read.result.ok && !memcmp(in, out, sizeof out));
  mock.i2c_tx.len = 0;
  start(ds1307_write_ram, &flash);
  run(1);
  SENT(0x08, 0xFE, 0x7D, 0x00);
  assert(flash.result.ok);
  start(ds1307_read_ram, &past);
  start(ds1307_write_ram, &none);
  assert(past.result.error == PANIO_SYM_invalid_address && none.result.ok && !mock.i2c_tx.len);
  start(ds1307_read_ram, &lost);
  mock.i2c_result = PANIO_ERR_NACK;
  run(2);
  assert(!lost.result.ok && lost.result.error == PANIO_SYM_nack && lost.done == 8);
}

static void check_nvram_concurrency(void) {
  reset();
  uint8_t out[20], in[20] = {0};
  for (uint8_t i = 0; i < sizeof out; i++) out[i] = i + 1;
  panio_ds1307_ram_op_t write = {.tx = out, .len = sizeof out};
  panio_ds1307_ram_op_t read = {.rx = in, .len = sizeof in};
  i2c_busy = 1;
  start(ds1307_write_ram, &write);
  start(ds1307_read_ram, &read);
  run(1);
  SENT(0x08, 1, 2, 3, 4, 5, 6, 7, 8);
  i2c_busy = 1;
  run(10);
  SENT(0x10, 9, 10, 11, 12, 13, 14, 15, 16, 0x18, 17, 18, 19, 20, 0x08, 0x10, 0x18);
  assert(write.result.ok && read.result.ok && !memcmp(in, out, sizeof in));
}

static void check_nvram_timeout(void) {
  reset();
  uint8_t out = 1, in = 0;
  registers[0x08] = 0x5A;
  panio_ds1307_ram_op_t write = {.tx = &out, .len = 1}, read = {.rx = &in, .len = 1};
  i2c_busy = 101;
  start(ds1307_write_ram, &write);
  start(ds1307_read_ram, &read);
  run(105);
  SENT(0x08);
  assert(write.result.error == PANIO_SYM_timeout && read.result.ok && in == 0x5A);
}

static panio_bm8563_t stick = {.address = 0x51};
TASK(bm8563_init, stick)
TASK(bm8563_read, stick)
TASK(bm8563_set, stick)

static void check_stick_rtc(void) {
  reset();
  panio_bm8563_op_t init = {0}, read = {0}, old = {0};
  start(bm8563_init, &init);
  run(1);
  SENT(0x00, 0x00, 0x00);
  assert(init.result.ok && mock.i2c_addr == 0x51);
  HOLD(2, 0xD9, 0xD8, 0xE3, 0xF1, 0xFB, 0x72, 0x26);
  start(bm8563_read, &read);
  run(1);
  SENT(0x02);
  assert(read.reading.ok && read.reading.value.voltageLow);
  assert(read.reading.value.year == 2026 && read.reading.value.month == 12);
  assert(read.reading.value.day == 31 && read.reading.value.dayOfWeek == 3);
  assert(read.reading.value.hour == 23 && read.reading.value.minute == 58);
  assert(read.reading.value.second == 59);
  panio_bm8563_op_t set = {.time = {2026, 12, 27, 13, 45, 9}};
  start(bm8563_set, &set);
  run(1);
  SENT(0x02, 0x09, 0x45, 0x13, 0x27, 0x00, 0x12, 0x26);
  panio_bm8563_op_t past = {.time = {.year = 1999, .month = 12, .day = 31}};
  start(bm8563_set, &past);
  run(1);
  SENT(0x02, 0x00, 0x00, 0x00, 0x31, 0x05, 0x92, 0x99);
  start(bm8563_read, &old);
  run(1);
  assert(set.result.ok && past.result.ok && old.reading.value.year == 1999);
  assert(!old.reading.value.voltageLow);
  panio_bm8563_op_t bad = {.time = {.year = 2100, .month = 1, .day = 1}};
  panio_bm8563_op_t leap = {.time = {.year = 1900, .month = 2, .day = 29}};
  start(bm8563_set, &bad);
  start(bm8563_set, &leap);
  assert(bad.result.error == PANIO_SYM_invalid_time && leap.result.error == PANIO_SYM_invalid_time);
}

static uint8_t rom_buf[2 + 32];
static panio_at24c32_t rom = {.address = 0x50, .buf = rom_buf, .buf_cap = 32};
TASK(at24c32_read, rom)
TASK(at24c32_write, rom)
TASK(at24c32_read_byte, rom)
TASK(at24c32_write_byte, rom)

/* 100 bytes from 0x01E go to five pages; the chip takes write_ms for each of them. */
static void check_eeprom(uint32_t write_ms) {
  reset();
  eeprom.write_ms = write_ms;
  uint8_t out[100], in[100] = {0};
  for (uint8_t i = 0; i < sizeof out; i++) out[i] = i + 1;
  panio_at24c32_op_t write = {.address = 0x1E, .tx = out, .len = sizeof out};
  panio_at24c32_op_t read = {.address = 0x1E, .rx = in, .len = sizeof in};
  start(at24c32_write, &write);
  start(at24c32_read, &read);
  assert(mock.i2c_tx.len == 4 && mock.i2c_tx.bytes[1] == 0x1E);
  run(write_ms);
  assert(eeprom.bytes[0x1F] == 2 && !eeprom.bytes[0x20] && !read.done);
  run(200);
  assert(write.result.ok && read.result.ok && !rom.busy);
  assert(!memcmp(&eeprom.bytes[0x1E], out, sizeof out) && !memcmp(in, out, sizeof out));
  assert(!eeprom.bytes[0x1D] && !eeprom.bytes[0x1E + 100] && !eeprom.bytes[0]);
}

static void check_eeprom_limits(void) {
  reset();
  static const uint8_t table[] PANIO_PROGMEM = {0x01, 0x82, 0xFF};
  uint8_t in[2] = {0};
  panio_at24c32_op_t put = {.address = 4095, .value = 0x5A}, get = {.address = 4095};
  panio_at24c32_op_t past = {.address = 4095, .rx = in, .len = 2}, beyond = {.address = 4096};
  panio_at24c32_op_t empty = {.address = 4096, .tx = table};
  panio_at24c32_op_t flash = {.address = 0x100, .tx = table, .len = 3, .tx_flash = true};
  start(at24c32_write_byte, &put);
  run(10);
  SENT(0x0F, 0xFF, 0x5A, 0x0F, 0xFF);
  start(at24c32_read_byte, &get);
  run(1);
  SENT(0x0F, 0xFF);
  assert(put.result.ok && get.byte.ok && get.byte.value == 0x5A);
  start(at24c32_read, &past);
  start(at24c32_read_byte, &beyond);
  start(at24c32_write, &empty);
  assert(past.result.error == PANIO_SYM_invalid_address && empty.result.ok);
  assert(!beyond.byte.ok && beyond.byte.error == PANIO_SYM_invalid_address && !mock.i2c_tx.len);
  start(at24c32_write, &flash);
  run(10);
  SENT(0x01, 0x00, 0xFE, 0x7D, 0x00, 0x01, 0x00);
}

static void check_eeprom_errors(void) {
  reset();
  uint8_t in[2] = {0};
  panio_at24c32_op_t absent = {.rx = in, .len = 2}, stuck = {.value = 1}, broken = {.value = 1};
  mock.i2c_result = PANIO_ERR_NACK;
  start(at24c32_read, &absent);
  run(1);
  assert(absent.result.error == PANIO_SYM_nack && !rom.busy);
  mock.i2c_result = PANIO_OK;
  eeprom.write_ms = 1000;
  start(at24c32_write_byte, &stuck);
  run(100);
  assert(stuck.result.error == PANIO_SYM_nack && !rom.busy);
  eeprom.busy_until = 0;
  start(at24c32_write_byte, &broken);
  run(1);
  mock.i2c_result = PANIO_ERR_ARB;
  run(10);
  assert(broken.result.error == PANIO_SYM_arbitration_lost && !rom.busy);
}

static panio_mmc5603_t compass = {.address = 0x30};
TASK(mmc5603_read, compass)

/* 16384 counts per gauss: 0.5 G is 50 uT. */
static void check_compass(void) {
  reset();
  compass = (panio_mmc5603_t){.address = 0x30};
  registers[0x39] = 0x10;
  registers[0x18] = 0x40;
  HOLD(0, 0x82, 0x00, 0x7E, 0x00, 0x80, 0x00, 0x00, 0x00, 0x10);
  panio_mmc5603_op_t first = {0}, next = {0};
  start(mmc5603_read, &first);
  start(mmc5603_read, &next);
  run(12);
  SENT(0x39, 0x1B, 0x08, 0x1B, 0x01, 0x18, 0x00);
  registers[0x18] = 0;
  run(1);
  assert(first.result.ok && !next.result.ok && mock.i2c_addr == 0x30);
  assert(fabsf(first.result.value.xUt - 51.2f) < 0.001f);
  assert(fabsf(first.result.value.yUt + 51.2f) < 0.001f);
  assert(fabsf(first.result.value.zUt - 0.00625f) < 0.00001f);
  run(12);
  SENT(0x1B, 0x01, 0x18);
  registers[0x18] = 0x40;
  run(10);
  SENT(0x18, 0x00);
  assert(next.result.ok && !compass.busy);
}

static void check_compass_errors(void) {
  reset();
  compass = (panio_mmc5603_t){.address = 0x30};
  panio_mmc5603_op_t other = {0}, stuck = {0}, lost = {0};
  registers[0x39] = 0x11;
  start(mmc5603_read, &other);
  run(1);
  SENT(0x39);
  assert(other.result.error == PANIO_SYM_wrong_chip_id && !compass.ready && !compass.busy);
  registers[0x39] = 0x10;
  start(mmc5603_read, &stuck);
  run(200);
  assert(stuck.result.error == PANIO_SYM_timeout && !compass.busy);
  mock.i2c_result = PANIO_ERR_NACK;
  start(mmc5603_read, &lost);
  run(1);
  assert(lost.result.error == PANIO_SYM_nack && !compass.busy);
}

static panio_mlx90393_t hall = {.address = 0x0C};
TASK(mlx90393_read, hall)

/* Status, temperature, X, Y and Z, as the chip answers to 0x4F. */
static void check_hall(void) {
  reset();
  hall = (panio_mlx90393_t){.address = 0x0C};
  HOLD(0x4F, 0x03, 0xB5, 0x86, 0x03, 0xE8, 0xFC, 0x18, 0xFF, 0x9C);
  panio_mlx90393_op_t first = {0}, next = {0}, failed = {0}, again = {0};
  start(mlx90393_read, &first);
  run(1);
  SENT(0x80);
  run(2);
  SENT(0xF0);
  run(22);
  SENT(0x60, 0x00, 0x7C, 0x00, 0x60, 0x00, 0x00, 0x04, 0x60, 0x00, 0x0A, 0x08, 0x3F, 0x4F);
  assert(first.result.ok && hall.ready && mock.i2c_addr == 0x0C);
  CLOSE(first.result.value.tempC, 30);
  CLOSE(first.result.value.xUt, 150);
  CLOSE(first.result.value.yUt, -150);
  CLOSE(first.result.value.zUt, -24.2f);
  start(mlx90393_read, &next);
  run(10);
  SENT(0x3F);
  run(2);
  SENT(0x4F);
  assert(next.result.ok);
  registers[0x4F] = 0x10;
  start(mlx90393_read, &failed);
  run(12);
  assert(!failed.result.ok && failed.result.error == PANIO_SYM_sensor_error && !hall.busy);
  mock.i2c_tx.len = 0;
  registers[0x4F] = 0x03;
  start(mlx90393_read, &again);
  run(1);
  SENT(0x80);
  run(30);
  assert(again.result.ok);
}

static void check_hall_status(uint8_t command, uint16_t sent) {
  reset();
  hall = (panio_mlx90393_t){.address = 0x0C};
  panio_mlx90393_op_t failed = {0}, retry = {0};
  registers[command] = 0x10;
  start(mlx90393_read, &failed);
  run(30);
  assert(failed.result.error == PANIO_SYM_sensor_error && mock.i2c_tx.len == sent);
  mock.i2c_tx.len = 0;
  registers[command] = 0;
  start(mlx90393_read, &retry);
  run(30);
  assert(retry.result.ok && mock.i2c_tx.bytes[0] == 0x80);
}
`;

const SHIFT_CHECKS = String.raw`
static void check_shift_out(void) {
  reset();
  static const uint8_t table[] PANIO_PROGMEM = {0x01, 0x82};
  const uint8_t two[] = {0x12, 0x34};
  panio_shift_out_t out = {.data = OUT_DATA, .clock = OUT_CLOCK, .latch = OUT_LATCH};
  mock.levels[OUT_LATCH] = mock.levels[OUT_CLOCK] = true;
  panio_shift_out_init(&out);
  assert(!mock.levels[OUT_LATCH] && !mock.levels[OUT_CLOCK]);
  panio_shift_out_write_byte(&out, 0xB1);
  assert(chain.outputs == 0xB1 && chain.clocks == 8 && chain.latches == 1);
  assert(!mock.levels[OUT_LATCH] && !mock.levels[OUT_CLOCK]);
  panio_shift_out_write(&out, two, 2, false);
  assert(chain.outputs == 0x1234 && chain.latches == 2);
  panio_shift_out_write(&out, table, 2, true);
  assert(chain.outputs == 0xFE7D);
  out.lsb_first = true;
  panio_shift_out_write(&out, two, 2, false);
  assert(chain.outputs == 0x482C);
  out.latch = PANIO_PIN_NONE;
  panio_shift_out_init(&out);
  panio_shift_out_write_byte(&out, 0x01);
  assert((chain.shift & 0xFF) == 0x80 && chain.latches == 4);
}

static void check_shift_in(void) {
  reset();
  uint8_t bytes[2];
  panio_shift_in_t in = {.data = IN_DATA, .clock = IN_CLOCK, .load = IN_LOAD};
  panio_shift_in_init(&in);
  assert(mock.levels[IN_LOAD] && !mock.levels[IN_CLOCK]);
  chain.inputs = 0xB134;
  assert(panio_shift_in_read_byte(&in) == 0xB1);
  chain.inputs = 0x81C2;
  panio_shift_in_read(&in, bytes, 2);
  assert(bytes[0] == 0x81 && bytes[1] == 0xC2);
  assert(mock.levels[IN_LOAD] && !mock.levels[IN_CLOCK]);
  in.lsb_first = true;
  panio_shift_in_read(&in, bytes, 2);
  assert(bytes[0] == 0x81 && bytes[1] == 0x43);
}

int main(void) {
  check_lcd_init();
  check_lcd_flush();
  check_lcd_long_flush();
  check_matrix();
  check_matrix_pair(max7219_set_intensity, 0x0A, 2, 9);
  check_matrix_pair(max7219_set_shutdown, 0x0C, 0, 1);
  check_touch();
  check_touch_recovery();
  check_shared_spi();
  check_rtc();
  check_rtc_dates();
  check_nvram();
  check_nvram_concurrency();
  check_nvram_timeout();
  check_stick_rtc();
  check_eeprom(5);
  check_eeprom(10);
  check_eeprom_limits();
  check_eeprom_errors();
  check_compass();
  check_compass_errors();
  check_hall();
  check_hall_status(0x80, 1);
  check_hall_status(0x60, 6);
  check_hall_status(0x3F, 15);
  check_shift_out();
  check_shift_in();
  return 0;
}
`;

function run(cmd: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { cwd: ROOT, timeout: 15_000 });
  expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
  return stdout.toString();
}

async function source(dir: string, extra = ""): Promise<string> {
  const file = join(dir, "wave1.c");
  const parts = [TYPES, HARNESS, SPI_CHECKS, I2C_CHECKS, SHIFT_CHECKS, extra];
  await Bun.write(file, parts.join("\n"));
  return file;
}

const SHARED_SPI = ["ST7735S", "MAX7219", "XPT2046"].map((name) => `-DPANIO_${name}_SHARED_BUS`);

// Exercise the HAL configuration routines with observable output latches and directions.
const PIN_PROBE = String.raw`
#include <assert.h>
#include "panio_hal.h"
enum { PIN_SS = 17, PIN_MOSI = 19, PIN_MISO = 16, PIN_SCK = 18, OTHER_CS = 13 };
static bool high[32], output[32];

static void check_pin(uint8_t pin) {
  if (pin == PIN_SS || pin == OTHER_CS) assert(!output[pin] || high[pin]);
}
static void drive(uint8_t pin, bool level) {
  high[pin] = level;
  check_pin(pin);
}
static void direction(uint8_t pin, bool out) {
  output[pin] = out;
  check_pin(pin);
}

int main(void) {
  uint8_t selects[] = {OTHER_CS, PIN_SS, OTHER_CS, PANIO_PIN_NONE, PIN_SS};
  for (size_t i = 0; i < sizeof selects; i++) {
    uint8_t cs = selects[i];
    assert(panio_hal_spi_configure(0, PIN_MOSI, PIN_MISO, PIN_SCK, cs, 1000000, 0) == PANIO_OK);
    assert(output[OTHER_CS] && high[OTHER_CS]);
    if (i > 0) assert(output[PIN_SS] && high[PIN_SS]);
  }
}
`;

const AVR_PINS = String.raw`
typedef struct { uint8_t port, mask; } avr_pin_t;
static struct { uint8_t owner, cs; } spi;
static uint8_t open_drain[32];
static bool find_pin(uint8_t id, avr_pin_t *pin) {
  *pin = (avr_pin_t){id, 1};
  return id < 32;
}
#define pin_drive(pin, level) drive((pin).port, level)
#define pin_output(pin) direction((pin).port, true)
#define pin_release(pin) direction((pin).port, false)
#define port_read(port) high[port]
#define pin_pull_up(pin, on) ((void)(on))
#define pwm_release(id) ((void)(id))
#define panio_hal_irq_save() 0
#define panio_hal_irq_restore(irq) ((void)(irq))
static bool spi_enable(uint32_t hz, uint8_t mode) {
  assert(output[PIN_SS] && high[PIN_SS]);
  return hz != 0 && mode <= 3;
}
`;

const RP2_PINS = String.raw`
typedef unsigned int uint;
typedef struct { uint8_t owner; } operation_t;
typedef int spi_inst_t;
enum { BUSES = 2, NUM_BANK0_GPIOS = 30, MIN_BUS_HZ = 10000, GPIO_OUT = 1, GPIO_IN = 0 };
#define atomic_lock() 0
#define atomic_unlock(irq) ((void)(irq))
#define gpio_init(pin) do { direction(pin, false); drive(pin, false); } while (0)
#define gpio_set_pulls(pin, up, down) ((void)(up))
#define gpio_set_function(pin, function) ((void)(pin))
#define gpio_set_dir direction
#define gpio_put drive
#define gpio_get(pin) high[pin]
#define SPI_INSTANCE(bus) NULL
#define spi_init(spi, hz) ((void)(spi))
#define spi_set_format(...) ((void)0)
#define get_core_num() 0
#define dma_irqn_set_channel_enabled(irq, channel, on) ((void)(channel))
#define panio_rp2_dma_claim(done, ctx) ((void)(done), (void)(ctx), 0)
#define panio_rp2_dma_release(channel) ((void)(channel))
#define complete(op, result) ((void)(op))
`;

test.each([
  ["avr", AVR_PINS, "static void write_pin("],
  ["rp2", RP2_PINS, "static uint32_t open_drain"],
])("%s keeps chip selects high when switching SPI devices", async (target, pins, gpioStart) => {
  const hal = await Bun.file(join(ROOT, `runtime/hal-${target}/hal_${target}.c`)).text();
  const gpio = hal.slice(hal.indexOf(gpioStart), hal.indexOf("void panio_hal_gpio_toggle("));
  const spiSource =
    target === "avr" ? await Bun.file(join(ROOT, "runtime/hal-avr/hal_avr_spi.c")).text() : hal;
  const spiStart = target === "avr" ? "panio_err_t panio_hal_spi_configure(" : "/* ---- SPI";
  const start = spiSource.indexOf(spiStart);
  const end = spiSource.indexOf("panio_err_t panio_hal_spi_transfer_async(");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const spi = spiSource.slice(start, end);
  await runPinProbe(PIN_PROBE, pins, gpio, spi);
});

const ESP32_PINS = String.raw`
#include <assert.h>
#define PANIO_ESP32_RGB_LED_PIN 8
#include "panio_hal.h"

typedef int gpio_num_t, ws2812_t;
static bool input;
static unsigned frames;
#define GPIO_NUM_MAX 49
#define GPIO_IS_VALID_GPIO(pin) ((pin) < GPIO_NUM_MAX)
#define panio_esp32_is_gpio GPIO_IS_VALID_GPIO
#define is_output GPIO_IS_VALID_GPIO
#define gpio_reset_pin(pin) ((void)(pin))
#define gpio_set_pull_mode(pin, pull) ((void)(pull))
#define gpio_pull_of(pull) (pull)
#define gpio_set_direction(pin, mode) ((void)(pin))
#define esp_rom_gpio_connect_out_signal(...) ((void)0)
#define gpio_get_level(pin) input
#define gpio_set_level(pin, level) ((void)(level))
#define panio_hal_irq_save() 0
#define panio_hal_irq_restore(irq) ((void)(irq))
#define pwm_release(pin) ((void)(pin))
#define ws2812_open(strip, pin) true
#define ws2812_send(strip, pixel, len, order) ((void)(pixel), ++frames, true)
#define rmt_tx_wait_all_done(...) ((void)0)
#define ws2812_close(strip) ((void)(strip))
static uint64_t output_levels;

int main(void) {
  const uint8_t pin = PANIO_ESP32_RGB_LED_PIN;
  panio_hal_gpio_configure(pin, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_write(pin, true);
  assert(frames == 2 && panio_hal_gpio_read(pin));
  panio_hal_gpio_configure(pin, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  assert(frames == 2 && !panio_hal_gpio_read(pin));
  input = true;
  assert(panio_hal_gpio_read(pin));
}
`;

test("ESP32 releases the onboard RGB LED when its pin becomes an input", async () => {
  const hal = await Bun.file(join(ROOT, "runtime/hal-esp32/hal_esp32.c")).text();
  const rgb = hal.slice(hal.indexOf("typedef void (*pin_action_t)"), hal.indexOf("/* ---- PWM:"));
  const start = hal.indexOf("#ifdef PANIO_ESP32_RGB_LED_PIN", hal.indexOf("/* ---- GPIO"));
  const gpio = hal.slice(start, hal.indexOf("static bool edge_level("));
  await runPinProbe(ESP32_PINS, rgb, gpio);
});

async function runPinProbe(...parts: string[]): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "panio-pins-"));
  try {
    const file = join(dir, "pins.c");
    const binary = join(dir, "pins");
    await Bun.write(file, parts.join("\n"));
    run(["cc", ...FLAGS, "-Os", file, "-o", binary]);
    run([binary]);
  } finally {
    await rm(dir, { recursive: true });
  }
}

test.each([
  ["separate SPI buses", []],
  ["a shared SPI bus", SHARED_SPI],
])(
  "Wave 1 C11 drivers on the runtime under ASan and UBSan with %s",
  async (_, defines) => {
    const dir = await mkdtemp(join(tmpdir(), "panio-wave1-"));
    try {
      const binary = join(dir, "wave1");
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

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;
test.skipIf(!avr)(
  "ATmega328P compiles every Wave 1 driver, keeps tables in flash and exposes SRAM sizes",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "panio-avr-wave1-"));
    try {
      const tool = join(avr ?? "", "bin", "avr-");
      const object = join(dir, "wave1.o");
      const names = [...TYPES.matchAll(/\} panio_(\w+)_t;/gu)]
        .map(([, name = ""]) => name)
        .filter((name) => WAVE_1.some((driver) => name.startsWith(driver)));
      const sizes = names.map((name) => `panio_${name}_t size_${name};`).join("\n");
      run([
        `${tool}gcc`,
        "-mmcu=atmega328p",
        ...FLAGS,
        "-Os",
        "-c",
        await source(dir, sizes),
        "-o",
        object,
      ]);
      const symbols = run([`${tool}nm`, "-S", "-t", "d", object]);
      const measured = [...symbols.matchAll(/(\d+) [BC] size_(\w+)$/gmu)];
      expect(measured.map(([, , name]) => name).toSorted()).toEqual(names.toSorted());
      const bytes = Object.fromEntries(measured.map(([, size, name]) => [name, Number(size)]));
      console.log("AVR SRAM (bytes)", bytes);
      expect(measured.filter(([, size]) => Number(size) > 64)).toBeEmpty();
      const tables = run([`${tool}objdump`, "-t", object]).matchAll(
        /(\S+)\s\S+ (PANIO_\w+)(?:\.\d+)?$/gmu,
      );
      expect(Object.fromEntries([...tables].map(([, section, name]) => [name, section]))).toEqual({
        PANIO_MLX90393_CONFIGURE: ".progmem.data",
        PANIO_RTC_OFFSETS: ".progmem.data",
        PANIO_ST7735S_INIT: ".progmem.data",
        PANIO_XPT2046_COMMANDS: ".progmem.data",
      });
    } finally {
      await rm(dir, { recursive: true });
    }
  },
  30_000,
);
