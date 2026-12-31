import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isJSDocLinkLike } from "tsrs/ast";
import { API, type Checker, ModuleKind, ModuleResolutionKind, ScriptTarget } from "tsrs/async";
import { createFileSystemLayer } from "tsrs/fs";

import { getBoard } from "#boards";
import { doctor } from "#builder";
import { generateBoardDts } from "#compiler";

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
  PANIO_SYM_wrong_chip_id, PANIO_SYM_not_initialized, PANIO_SYM_invalid_channel,
  PANIO_SYM_time_lost, PANIO_SYM_invalid_time, PANIO_SYM_framing, PANIO_SYM_overrun,
  PANIO_SYM_buffer_overflow
};

typedef struct { bool ok; uint8_t error; } status_t;
typedef struct { bool ok; uint8_t error; float value; } scalar_t;
typedef struct { uint8_t pin, samples; } panio_analog_t;
typedef struct {
  uint32_t sum;
  uint16_t sample, result;
  float ratio;
  uint8_t done, retries;
  panio_err_t err;
} panio_analog_op_t;

typedef struct {
  uint8_t *rx_buf;
  char *line_buf, *tx_buf;
  uint32_t baud;
  uint16_t rx_cap, head, count;
  uint8_t bus, tx, rx;
  bool tx_busy, rx_busy, cut, discard_line;
} panio_uart_t;
typedef struct {
  panio_err_t err;
  bool started;
  uint8_t value;
  status_t result;
} panio_uart_write_op_t;
typedef struct {
  panio_uart_write_op_t write;
  uint8_t *bytes;
  uint16_t len;
} panio_uart_text_op_t;
typedef struct {
  panio_err_t err;
  bool started;
  uint16_t length;
  struct { bool ok; uint8_t error, value; } byte;
  struct { bool ok; uint8_t error; const char *value; } line;
} panio_uart_read_op_t;

typedef struct {
  uint16_t min_us, max_us, range_deg;
  uint8_t pin;
  bool attached;
} panio_servo_t;
typedef struct {
  uint32_t freq_hz;
  uint8_t pwm_pin, in1, in2;
  bool inverted, configured;
} panio_motor_t;
typedef struct { uint32_t generation; uint16_t duty; uint8_t pin; } panio_buzzer_t;
typedef struct {
  uint32_t generation, duration_ms;
  uint16_t freq_hz;
  bool started;
} panio_buzzer_op_t;
typedef struct {
  panio_rt_t *rt;
  void (*emit)(int32_t delta);
  int32_t position;
  int16_t accum;
  uint8_t steps_per_detent, pin_a, pin_b, state;
  bool reversed;
} panio_encoder_t;
typedef struct {
  panio_rt_t *rt;
  uint16_t max_us, rise_us, fall_us;
  uint8_t trigger, echo, active_task, phase;
} panio_ultrasonic_t;
typedef struct { scalar_t result; } panio_ultrasonic_op_t;

#define TRANSFER panio_err_t err; uint8_t step, retries
typedef struct { uint8_t bus, address, accel_sel, gyro_sel; bool ready; } panio_mpu6050_t;
typedef struct {
  TRANSFER;
  uint8_t tx[2], rx[14];
  status_t result;
  struct {
    bool ok;
    uint8_t error;
    struct { float accelX, accelY, accelZ, temperatureC, gyroX, gyroY, gyroZ; } value;
  } reading;
} panio_mpu6050_op_t;

typedef struct { uint8_t bus, address; } panio_ds3231_t;
typedef struct { uint16_t year; uint8_t month, day, hours, minutes, seconds; } time_fields_t;
typedef struct {
  TRANSFER;
  uint8_t tx[8], rx[7];
  uint16_t year;
  uint8_t month, day, hours, minutes, seconds;
  status_t result;
  struct { bool ok; uint8_t error; time_fields_t value; } reading;
} panio_ds3231_op_t;

typedef struct { uint8_t bus, address; float shunt_ohms; } panio_ina219_t;
typedef struct {
  TRANSFER;
  uint8_t tx[1], rx[2];
  struct {
    bool ok;
    uint8_t error;
    struct { float busVolts, shuntVolts, currentAmps, powerWatts; } value;
  } result;
} panio_ina219_op_t;
typedef struct { uint8_t bus, address; uint16_t range_mv; bool busy; } panio_ads1115_t;
typedef struct {
  TRANSFER;
  uint8_t tx[3], rx[2], channel, polls;
  scalar_t result;
} panio_ads1115_op_t;
typedef struct {
  uint8_t bus, address, prescale;
  uint32_t freq_hz;
  bool ready;
} panio_pca9685_t;
typedef struct {
  TRANSFER;
  uint8_t tx[5], channel;
  float duty;
  uint16_t us;
  status_t result;
} panio_pca9685_op_t;

typedef struct {
  uint16_t t1;
  int16_t t2, t3;
  uint16_t p1;
  int16_t p2_9[8], h2, h4, h5;
  uint8_t h1, h3;
  int8_t h6;
  uint8_t bus, address;
  bool ready;
  uint8_t tx[8], rx[33];
} panio_bme280_t;
typedef struct {
  struct {
    bool ok;
    uint8_t error;
    struct { float temperatureC, pressurePa, humidityPct; } value;
  } reading;
  panio_err_t err;
  status_t result;
  uint8_t step;
} panio_bme280_op_t;

typedef struct { uint8_t *data; int16_t width, height; bool mono1; } panio_canvas_t;
#define PANIO_SSD1306_MIN_TX 27
typedef struct {
  panio_canvas_t canvas;
  uint8_t *tx;
  uint8_t bus, address;
  bool busy;
} panio_ssd1306_t;
typedef struct {
  TRANSFER;
  status_t result;
  uint8_t value;
  bool on;
} panio_ssd1306_op_t;
typedef struct {
  panio_canvas_t canvas;
  uint32_t freq_hz;
  uint8_t args[4], command, bus, sck, mosi, cs, dc, rst;
  bool busy;
} panio_gc9a01_t;
typedef struct {
  const uint8_t *data;
  uint16_t len, cursor;
  panio_err_t err;
  status_t result;
  uint8_t step, phase, settle_ms, retries, left;
} panio_gc9a01_op_t;

typedef struct {
  bool ok;
  uint8_t error;
  struct { float busVolts, shuntVolts, currentAmps, powerWatts; } value;
} power_t;
typedef struct { float shunt_ohms; uint8_t bus, address, state; } panio_ina226_t;
typedef struct { TRANSFER; uint8_t tx[3], rx[2]; power_t result; } panio_ina226_op_t;
typedef struct { float shunt_ohms[3]; uint8_t bus, address, state; } panio_ina3221_t;
typedef struct { TRANSFER; uint8_t tx[3], rx[2], channel; power_t result; } panio_ina3221_op_t;

typedef struct {
  float scale;
  int32_t offset;
  uint8_t dout, sck, gain_pulses;
  bool gain_set;
} panio_hx711_t;
typedef struct {
  int32_t sum;
  struct { bool ok; uint8_t error; int32_t value; } raw;
  scalar_t weight;
  status_t result;
  panio_err_t err;
  uint8_t polls, samples, taken;
} panio_hx711_op_t;

typedef struct { uint8_t bus, address; } panio_mt6701_t;
typedef struct {
  TRANSFER;
  uint8_t tx[1], rx[2];
  struct { bool ok; uint8_t error; struct { float degrees; uint16_t raw; } value; } result;
} panio_mt6701_op_t;
typedef struct { uint8_t bus, address; } panio_as5600_t;
typedef struct {
  TRANSFER;
  uint8_t tx[1], rx[3];
  struct {
    bool ok;
    uint8_t error;
    struct {
      float degrees;
      uint16_t raw;
      bool magnetDetected, magnetTooWeak, magnetTooStrong;
    } value;
  } result;
} panio_as5600_op_t;

typedef struct {
  uint32_t baud;
  uint8_t bus, tx, rx, len;
  bool busy;
  uint8_t frame[48];
} panio_ld2410c_t;
typedef struct {
  panio_err_t err;
  uint16_t received;
  bool started;
  struct {
    bool ok;
    uint8_t error;
    struct {
      uint16_t movingDistanceCm, stationaryDistanceCm, detectionDistanceCm;
      uint8_t targetState, movingEnergy, stationaryEnergy;
    } value;
  } result;
} panio_ld2410c_op_t;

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

typedef struct { uint8_t pin; bool level; } panio_digital_out_t;
typedef struct { panio_rt_t *rt; void (*emit)(bool level); uint8_t pin; bool active_low; } panio_digital_in_t;
`;

const HARNESS = String.raw`
static panio_rt_t rt;
static uint8_t adc_busy, i2c_busy, pwm_busy;
static panio_err_t uart_fault, uart_late_fault;
static const uint8_t *pending_tx;
static uint32_t pwm_hz[MOCK_PINS];
static uint8_t pwm_refused;

#ifndef __AVR__
/* Flash reads arrive inverted, so that a plain memcpy from flash shows on the wire. */
static void read_flash(uint8_t *to, const uint8_t *from, size_t size) {
  for (size_t i = 0; i < size; i++) to[i] = (uint8_t)~from[i];
}
#undef PANIO_READ_FLASH
#define PANIO_READ_FLASH read_flash
#endif

static panio_err_t adc_read(uint8_t pin, uint8_t task, uint16_t *value) {
  if (!adc_busy) return panio_hal_adc_read_async(pin, task, value);
  adc_busy--;
  return PANIO_ERR_BUSY;
}

static panio_err_t transfer(uint8_t bus, uint8_t address, const uint8_t *tx, uint16_t n,
                            uint8_t *rx, uint16_t len, uint8_t task, panio_err_t *err) {
  if (n + len == 0) return PANIO_ERR_INVALID;
  if (i2c_busy) {
    i2c_busy--;
    return PANIO_ERR_BUSY;
  }
  pending_tx = tx;
  return panio_hal_i2c_write_read_async(bus, address, tx, n, rx, len, task, err);
}

static panio_err_t configure_pwm(uint8_t pin, uint32_t hz) {
  if (pwm_busy) {
    pwm_busy--;
    return PANIO_ERR_BUSY;
  }
  if (pin == pwm_refused) return PANIO_ERR_INVALID;
  pwm_hz[pin] = hz;
  return panio_hal_pwm_configure(pin, hz);
}

static void stop_pwm(uint8_t pin) {
  pwm_hz[pin] = 0;
  panio_hal_pwm_stop(pin);
}

/* The mock supplies a fixed reply. Consume only what fit before the ring wrapped. */
static panio_err_t uart_read(uint8_t bus, uint8_t *rx, uint16_t cap, uint16_t *length,
                             uint8_t task, panio_err_t *err) {
  static panio_err_t ignored;
  if (uart_fault != PANIO_OK) return uart_fault;
  bool fails = uart_late_fault != PANIO_OK;
  if (fails) *err = uart_late_fault;
  uart_late_fault = PANIO_OK;
  panio_err_t status =
      panio_hal_uart_read_async(bus, rx, cap, length, task, fails ? &ignored : err);
  if (status == PANIO_OK) {
    uint16_t used = mock.uart_rx.len < cap ? mock.uart_rx.len : cap;
    mock.uart_rx.len -= used;
    memmove(mock.uart_rx.bytes, mock.uart_rx.bytes + used, mock.uart_rx.len);
  }
  return status;
}

/* Each SPI bus has one configuration at a time and is busy until its transfer completes. */
enum { LCD_CS = 17, LCD_DC = 20, LCD_RST = 21, RAW_CS = 13, COMMAND = 0x100 };
static struct { uint32_t busy_until, hz; uint8_t cs, mode, miso; } spi[2];
static uint16_t wire[1024], wire_len, wire_calls;
static uint32_t wire_ms[1024];
static mock_capture_t raw_tx;

static panio_err_t configure_spi(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck, uint8_t cs,
                                 uint32_t hz, uint8_t mode) {
  if (mock.now_ms < spi[bus].busy_until) return PANIO_ERR_BUSY;
  spi[bus].cs = cs;
  spi[bus].hz = hz;
  spi[bus].mode = mode;
  spi[bus].miso = miso;
  return panio_hal_spi_configure(bus, mosi, miso, sck, cs, hz, mode);
}

static panio_err_t transfer_spi(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                uint8_t task, panio_err_t *err) {
  if (len == 0) return PANIO_ERR_INVALID;
  if (mock.now_ms < spi[bus].busy_until) return PANIO_ERR_BUSY;
  spi[bus].busy_until = mock.now_ms + 1;
  if (spi[bus].cs == LCD_CS) {
    wire_calls++;
    for (size_t i = 0; i < len; i++) {
      wire_ms[wire_len] = mock.now_ms;
      wire[wire_len++] = mock.levels[LCD_DC] ? tx[i] : COMMAND | tx[i];
    }
  } else {
    memcpy(raw_tx.bytes + raw_tx.len, tx, len);
    raw_tx.len += (uint16_t)len;
  }
  return rx == NULL ? panio_hal_spi_write_async(bus, tx, len, task, err)
                    : panio_hal_spi_transfer_async(bus, tx, rx, len, task, err);
}

/* HX711: shifts a bit out on each rising sck edge and holds dout high from the 25th on. */
enum { CELL_SCK = 10, CELL_DOUT = 11 };
static struct { uint32_t code, rose_us; uint8_t pulses; } cell;
static uint32_t clock_us;
static uint8_t masked;

static uint32_t read_us(void) { return clock_us++; }

static uint32_t mask_irqs(void) {
  masked++;
  return panio_hal_irq_save();
}

static void unmask_irqs(uint32_t state) {
  masked--;
  panio_hal_irq_restore(state);
}

static void write_pin(uint8_t pin, bool level) {
  if (pin == CELL_SCK && level != mock.levels[pin]) {
    assert(masked == 1);
    if (level) {
      cell.rose_us = clock_us;
      cell.pulses++;
      mock.levels[CELL_DOUT] = cell.pulses > 24 || ((cell.code >> (24 - cell.pulses)) & 1);
    } else {
      assert(clock_us - cell.rose_us >= 2 && clock_us - cell.rose_us < 50);
    }
  }
  panio_hal_gpio_write(pin, level);
}

#define panio_hal_spi_configure configure_spi
#define panio_hal_spi_transfer_async transfer_spi
#define panio_hal_spi_write_async(bus, tx, len, task, err) \
  transfer_spi(bus, tx, NULL, len, task, err)
#define panio_hal_i2c_read_async(bus, addr, rx, len, task, err) \
  transfer(bus, addr, NULL, 0, rx, len, task, err)
#define panio_hal_gpio_write write_pin
#define panio_hal_now_us read_us
#define panio_hal_irq_save mask_irqs
#define panio_hal_irq_restore unmask_irqs
#define panio_hal_uart_read_async uart_read
#define panio_hal_adc_read_async adc_read
#define panio_hal_pwm_configure configure_pwm
#define panio_hal_pwm_stop stop_pwm
#define panio_hal_i2c_write_read_async transfer
#define panio_hal_i2c_write_async(bus, addr, tx, n, task, err) \
  transfer(bus, addr, tx, n, NULL, 0, task, err)

#include "i2c.c"
#include "bme280.c"
#include "analog.c"
#include "utf8.c"
#include "uart.c"
#include "motor.c"
#include "buzzer.c"
#include "encoder.c"
#include "ultrasonic.c"
#include "mpu6050.c"
#include "ds3231.c"
#include "ina219.c"
#include "ads1115.c"
#include "pca9685.c"
#include "ssd1306.c"
#include "gc9a01.c"
#include "ina226.c"
#include "ina3221.c"
#include "hx711.c"
#include "mt6701.c"
#include "as5600.c"
#include "ld2410c.c"
#include "bus.c"
#include "gpio.c"

static void reset(void) {
  mock_reset(0);
  panio_rt_init(&rt);
  adc_busy = i2c_busy = pwm_busy = 0;
  uart_fault = uart_late_fault = PANIO_OK;
  pwm_refused = PANIO_PIN_NONE;
  memset(pwm_hz, 0, sizeof pwm_hz);
  memset(spi, 0, sizeof spi);
  wire_len = wire_calls = raw_tx.len = 0;
}

static void run(uint32_t ms) { mock_run_for(&rt, ms); }

static void start(panio_poll_fn_t poll, void *op) {
  assert(panio_rt_spawn(&rt, poll, op) != PANIO_TASK_NONE);
  run(0);
}

#define TASK(name, dev) static panio_poll_t name(void *op, const panio_ctx_t *ctx) { \
  return panio_##name(&dev, op, ctx); \
}
#define CLOSE(actual, expected) assert(fabsf((actual) - (expected)) < 0.00001f)
#define REPLY(...) do { \
  const uint8_t bytes[] = {__VA_ARGS__}; \
  memcpy(mock.i2c_reply, bytes, sizeof bytes); \
} while (0)
#define SENT(...) do { \
  const uint8_t bytes[] = {__VA_ARGS__}; \
  assert(mock.i2c_tx.len == sizeof bytes); \
  assert(memcmp(mock.i2c_tx.bytes, bytes, sizeof bytes) == 0); \
  mock.i2c_tx.len = 0; \
} while (0)
`;

const PERIPHERALS = String.raw`
static panio_analog_t adc = {.pin = 26, .samples = 3};
TASK(analog_read, adc)
TASK(analog_read_ratio, adc)

static void check_adc(void) {
  reset();
  panio_analog_op_t read = {0}, ratio = {0};
  adc_busy = 2;
  start(analog_read, &read);
  run(2);
  mock.adc[26] = 100;
  run(1);
  adc_busy = 1;
  mock.adc[26] = 200;
  run(2);
  assert(!read.result);
  run(1);
  assert(read.result == 100);
  mock.adc[26] = 65535;
  adc.samples = 64;
  start(analog_read_ratio, &ratio);
  run(64);
  assert(ratio.ratio == 1.0f);
  adc.samples = 2;
  read = (panio_analog_op_t){0};
  start(analog_read, &read);
  mock.adc[26] = 0;
  run(2);
  assert(read.result == 32768);
}

enum { RX_SIZE = 4, TX_SIZE = 2 };
static uint8_t received[RX_SIZE], sent[TX_SIZE];
static char line_chars[RX_SIZE + 1], tx_chars[TX_SIZE + 1];
#define NEW_UART {.rx_buf = received, .line_buf = line_chars, .tx_buf = tx_chars, \
                  .rx_cap = RX_SIZE, .tx = 0, .rx = 1, .baud = 9600}

static panio_uart_t uart = NEW_UART;
TASK(uart_write, uart)
TASK(uart_write_byte, uart)
TASK(uart_read_byte, uart)
TASK(uart_read_line, uart)

static void input(const char *chunk) {
  mock.uart_rx.len = (uint16_t)strlen(chunk);
  memcpy(mock.uart_rx.bytes, chunk, mock.uart_rx.len);
}

static void check_uart(void) {
  reset();
  panio_uart_init(&uart);
  panio_uart_text_op_t text = {.bytes = sent};
  panio_uart_write_op_t byte = {.value = 255};
  panio_uart_read_op_t first = {0}, line = {0}, next = {0};
  uart.cut = true;
  start(uart_write, &text);
  assert(text.write.result.error == PANIO_SYM_buffer_overflow && !mock.uart_tx.len);
  text = (panio_uart_text_op_t){.bytes = sent};
  input("*\xc3");
  start(uart_read_byte, &first);
  strcpy(uart.tx_buf, "\xc3\xa9");
  start(uart_write, &text);
  start(uart_write_byte, &byte);
  run(1);
  assert(first.byte.ok && first.byte.value == 42 && text.write.result.ok);
  input("\xa9\r\nA");
  start(uart_read_line, &line);
  run(2);
  assert(line.line.ok && !strcmp(line.line.value, "\xc3\xa9"));
  assert(byte.result.ok && mock.uart_tx.len == 3);
  assert(!memcmp(mock.uart_tx.bytes, "\xc3\xa9\xff", 3));
  input("\n\nB");
  start(uart_read_line, &next);
  run(1);
  assert(next.line.ok && !strcmp(next.line.value, "A"));
  next = (panio_uart_read_op_t){0};
  start(uart_read_line, &next);
  assert(next.line.ok && !strcmp(next.line.value, ""));
  first = (panio_uart_read_op_t){0};
  start(uart_read_byte, &first);
  run(1);
  assert(first.byte.ok && first.byte.value == 'B');
}

static void check_lines(void) {
  reset();
  uart = (panio_uart_t)NEW_UART;
  panio_uart_init(&uart);
  panio_uart_read_op_t line = {0}, over = {0}, next = {0};
  input("abcd");
  start(uart_read_line, &line);
  input("\r\n12");
  run(2);
  assert(line.line.ok && !strcmp(line.line.value, "abcd"));
  input("345");
  start(uart_read_line, &over);
  run(1);
  assert(!over.line.ok && over.line.error == PANIO_SYM_buffer_overflow);
  input("67\nok\n");
  start(uart_read_line, &next);
  run(3);
  assert(next.line.ok && !strcmp(next.line.value, "ok"));
}

static void check_byte_after_overflow(void) {
  reset();
  uart = (panio_uart_t)NEW_UART;
  panio_uart_init(&uart);
  panio_uart_read_op_t over = {0}, byte = {0};
  input("123456\n!");
  start(uart_read_line, &over);
  run(2);
  assert(over.line.error == PANIO_SYM_buffer_overflow);
  start(uart_read_byte, &byte);
  assert(byte.byte.ok && byte.byte.value == '!');
}

static void check_uart_recovery(void) {
  reset();
  uart = (panio_uart_t)NEW_UART;
  panio_uart_init(&uart);
  panio_uart_read_op_t partial = {0}, byte = {0}, line = {0};
  input("a");
  start(uart_read_line, &partial);
  uart_fault = PANIO_ERR_FRAMING;
  run(1);
  assert(partial.line.error == PANIO_SYM_framing);
  uart_fault = PANIO_ERR_OVERRUN;
  start(uart_read_byte, &byte);
  assert(byte.byte.error == PANIO_SYM_overrun);
  uart_fault = PANIO_OK;
  input("\x80" "A\n!");
  start(uart_read_line, &line);
  byte = (panio_uart_read_op_t){0};
  start(uart_read_byte, &byte);
  run(2);
  assert(line.line.ok && !strcmp(line.line.value, "\xef\xbf\xbd" "A"));
  assert(byte.byte.ok && byte.byte.value == '!');
}

static void check_motors(void) {
  reset();
  panio_servo_t servo = {.pin = 4, .min_us = 1000, .max_us = 2000, .range_deg = 90};
  pwm_busy = 1;
  panio_servo_write(&servo, 45);
  assert(!mock.duty[4]);
  panio_servo_write(&servo, 45);
  assert(pwm_hz[4] == 50 && mock.duty[4] == 4915);
  panio_servo_write(&servo, 180);
  assert(mock.duty[4] == 6554);
  panio_servo_write(&servo, NAN);
  assert(mock.duty[4] == 3277);
  panio_servo_write(&servo, -5);
  assert(mock.duty[4] == 3277);
  panio_servo_detach(&servo);
  assert(!mock.duty[4] && !pwm_hz[4]);
  panio_servo_write_us(&servo, 25000);
  assert(pwm_hz[4] == 50 && mock.duty[4] == 65535);
  panio_motor_t motor = {.pwm_pin = 4, .in1 = 6, .in2 = 7, .freq_hz = 2000, .inverted = true};
  pwm_busy = 1;
  panio_motor_drive(&motor, 0.25f);
  assert(!mock.levels[6] && !mock.levels[7] && mock.duty[4] == 65535);
  panio_motor_coast(&motor);
  assert(pwm_hz[4] == 2000 && !mock.levels[6] && !mock.levels[7] && !mock.duty[4]);
  panio_motor_drive(&motor, 0.25f);
  assert(!mock.levels[6] && mock.levels[7] && mock.duty[4] == 16384);
  panio_motor_drive(&motor, -2);
  assert(mock.levels[6] && !mock.levels[7] && mock.duty[4] == 65535);
  panio_motor_brake(&motor);
  assert(mock.levels[6] && mock.levels[7] && mock.duty[4] == 65535);
  panio_motor_drive(&motor, 0);
  assert(!mock.levels[6] && !mock.levels[7] && !mock.duty[4]);
}

static void check_two_pin_motor(void) {
  reset();
  panio_motor_t motor = {.pwm_pin = PANIO_PIN_NONE, .in1 = 6, .in2 = 7, .freq_hz = 20000};
  pwm_busy = 1;
  panio_motor_drive(&motor, 1);
  assert(!mock.duty[6] && !mock.duty[7]);
  pwm_refused = 7;
  panio_motor_drive(&motor, 1);
  assert(!pwm_hz[6] && !mock.duty[6]);
  pwm_refused = PANIO_PIN_NONE;
  panio_motor_drive(&motor, 0.25f);
  assert(pwm_hz[6] == 20000 && pwm_hz[7] == 20000);
  assert(mock.duty[6] == 16384 && !mock.duty[7]);
  panio_motor_drive(&motor, -2);
  assert(!mock.duty[6] && mock.duty[7] == 65535);
  panio_motor_drive(&motor, NAN);
  assert(!mock.duty[6] && !mock.duty[7]);
  panio_motor_brake(&motor);
  assert(mock.duty[6] == 65535 && mock.duty[7] == 65535);
  panio_motor_coast(&motor);
  assert(!mock.duty[6] && !mock.duty[7]);
  motor.inverted = true;
  panio_motor_drive(&motor, 0.5f);
  assert(!mock.duty[6] && mock.duty[7] == 32768);
}

static panio_buzzer_t buzzer = {.pin = 4, .duty = 16384};
TASK(buzzer_beep, buzzer)

static void check_buzzer(void) {
  reset();
  panio_buzzer_op_t first = {.freq_hz = 440, .duration_ms = 5};
  panio_buzzer_op_t second = {.freq_hz = 220, .duration_ms = 0};
  start(buzzer_beep, &first);
  run(4);
  assert(pwm_hz[4] == 440 && mock.duty[4] == 16384);
  panio_buzzer_tone(&buzzer, 880);
  run(1);
  assert(pwm_hz[4] == 880 && mock.duty[4] == 16384);
  panio_buzzer_tone(&buzzer, 0);
  assert(!mock.duty[4]);
  start(buzzer_beep, &second);
  assert(pwm_hz[4] == 220 && mock.duty[4]);
  run(1);
  assert(!mock.duty[4]);
}

static int32_t turns[2];
static uint8_t turn_count;
static void emit(int32_t delta) {
  assert(turn_count < 2);
  turns[turn_count++] = delta;
}

static void check_encoder(void) {
  reset();
  panio_encoder_t enc = {.rt = &rt, .pin_a = 6, .pin_b = 7, .steps_per_detent = 4, .emit = emit};
  panio_encoder_t reverse = enc;
  reverse.steps_per_detent = 2;
  reverse.reversed = true;
  reverse.emit = NULL;
  panio_encoder_init(&enc, PANIO_GPIO_PULL_UP);
  panio_encoder_init(&reverse, PANIO_GPIO_PULL_UP);
  const uint8_t pins[] = {6, 6, 6, 7, 6, 7, 7, 6, 7, 6};
  for (uint8_t i = 0; i < 6; i++) mock_gpio_edge(pins[i], !mock.levels[pins[i]]);
  run(0);
  assert(panio_encoder_position(&enc) == 1 && panio_encoder_position(&reverse) == -2);
  panio_encoder_reset(&reverse);
  assert(!panio_encoder_position(&reverse));
  for (uint8_t i = 6; i < sizeof pins; i++) mock_gpio_edge(pins[i], !mock.levels[pins[i]]);
  run(0);
  assert(turn_count == 2 && turns[0] == 1 && turns[1] == -1 && !panio_encoder_position(&enc));
}

static panio_ultrasonic_t sonar = {.rt = &rt, .trigger = 6, .echo = 7, .max_us = 580};
TASK(ultrasonic_read, sonar)

static void check_sonar(void) {
  reset();
  panio_ultrasonic_init(&sonar);
  panio_ultrasonic_op_t read = {0}, other = {0}, late = {0}, missing = {0};
  start(ultrasonic_read, &read);
  assert(mock.levels[6]);
  start(ultrasonic_read, &other);
  assert(other.result.error == PANIO_SYM_timeout);
  run(1);
  assert(mock.levels[6]);
  run(1);
  assert(!mock.levels[6]);
  assert(panio_rt_isr_push((panio_isr_event_t){PANIO_EVENT_GPIO_EDGE, 7, 1, 65500}));
  assert(panio_rt_isr_push((panio_isr_event_t){PANIO_EVENT_GPIO_EDGE, 7, 0, 544}));
  run(0);
  assert(read.result.ok && read.result.value == 10);
  start(ultrasonic_read, &late);
  run(2);
  assert(panio_rt_isr_push((panio_isr_event_t){PANIO_EVENT_GPIO_EDGE, 7, 1, 1000}));
  assert(panio_rt_isr_push((panio_isr_event_t){PANIO_EVENT_GPIO_EDGE, 7, 0, 6000}));
  run(0);
  assert(late.result.error == PANIO_SYM_timeout && !late.result.ok);
  start(ultrasonic_read, &missing);
  run(2);
  mock_gpio_edge(7, true);
  run(3);
  assert(!missing.result.error);
  run(1);
  assert(missing.result.error == PANIO_SYM_timeout && !missing.result.ok);
}
`;

const CHIPS = String.raw`
static panio_mpu6050_t imu = {.address = 0x69, .accel_sel = 2, .gyro_sel = 1};
TASK(mpu6050_init, imu)
TASK(mpu6050_read, imu)

static void check_imu(void) {
  reset();
  panio_mpu6050_op_t bad = {0}, init = {0}, read = {0};
  start(mpu6050_read, &bad);
  assert(bad.reading.error == PANIO_SYM_not_initialized);
  start(mpu6050_init, &bad);
  run(1);
  assert(bad.result.error == PANIO_SYM_wrong_chip_id);
  SENT(0x75);
  REPLY(0x68);
  start(mpu6050_init, &init);
  run(51);
  SENT(0x75, 0x6B, 1);
  run(3);
  SENT(0x1B, 8, 0x1C, 16);
  assert(init.result.ok && mock.i2c_addr == 0x69);
  REPLY(0x10,0, 0xE0,0, 8,0, 0xFE,0xAC, 2,0x8F, 0xFA,0xE2, 0,0);
  start(mpu6050_read, &read);
  run(1);
  SENT(0x3B);
  assert(read.reading.ok);
  CLOSE(read.reading.value.accelX, 1);
  CLOSE(read.reading.value.accelY, -2);
  CLOSE(read.reading.value.accelZ, 0.5f);
  CLOSE(read.reading.value.temperatureC, 35.53f);
  CLOSE(read.reading.value.gyroX, 10);
  CLOSE(read.reading.value.gyroY, -20);
  CLOSE(read.reading.value.gyroZ, 0);
  mock.i2c_result = PANIO_ERR_NACK;
  init = (panio_mpu6050_op_t){0};
  start(mpu6050_init, &init);
  run(1);
  assert(init.result.error == PANIO_SYM_nack && !imu.ready);
}

static panio_ds3231_t rtc = {.address = 0x68};
TASK(ds3231_read, rtc)
TASK(ds3231_set, rtc)

static void check_clock(void) {
  reset();
  const uint8_t raw[] = {0x52, 0x72, 0x69, 0x23}, hour[] = {0, 12, 21, 23};
  for (uint8_t i = 0; i < sizeof raw; i++) {
    panio_ds3231_op_t op = {0};
    REPLY(0);
    start(ds3231_read, &op);
    REPLY(0x59, 0x43, raw[i], 3, 0x21, 0x92, 0x07);
    run(2);
    SENT(0x0F, 0);
    time_fields_t t = op.reading.value;
    assert(op.reading.ok && t.year == 2107 && t.month == 12 && t.day == 21);
    assert(t.hours == hour[i] && t.minutes == 43 && t.seconds == 59);
  }
  panio_ds3231_op_t lost = {0};
  REPLY(0x8B);
  start(ds3231_read, &lost);
  run(1);
  SENT(0x0F);
  assert(lost.reading.error == PANIO_SYM_time_lost);
  panio_ds3231_op_t set = {.year=2100, .month=1, .day=1, .hours=23, .minutes=45, .seconds=56};
  REPLY(0x88);
  start(ds3231_set, &set);
  run(3);
  SENT(0, 0x56, 0x45, 0x23, 6, 1, 0x81, 0, 0x0F, 0x0F, 0x0B);
  assert(set.result.ok);
}

static void check_dates(void) {
  reset();
  panio_ds3231_op_t invalid[] = {
    {.year=1999, .month=12, .day=31}, {.year=2200, .month=1, .day=1},
    {.year=2100, .month=2, .day=29}, {.year=2023, .month=2, .day=29},
    {.year=2000, .month=4, .day=31}, {.year=2000, .month=13, .day=1},
    {.year=2000, .month=1, .day=0}, {.year=2024, .month=2, .day=29, .hours=24},
    {.year=2024, .month=2, .day=29, .seconds=60}, {.year=2024, .month=2, .day=29, .minutes=60}
  };
  for (size_t i = 0; i < sizeof invalid / sizeof *invalid; i++) {
    start(ds3231_set, &invalid[i]);
    assert(invalid[i].result.error == PANIO_SYM_invalid_time);
  }
  assert(mock.i2c_tx.len == 0);
  panio_ds3231_op_t leap = {.year=2000, .month=2, .day=29};
  start(ds3231_set, &leap);
  run(3);
  assert(leap.result.ok);
  SENT(0, 0, 0, 0, 3, 0x29, 2, 0, 0x0F, 0x0F, 0x03);
}

static panio_ina219_t meter = {.address = 0x40, .shunt_ohms = 0.1f};
TASK(ina219_read, meter)

static void check_meter(void) {
  reset();
  panio_ina219_op_t read = {0}, blocked = {0};
  REPLY(0xFC, 0x18);
  start(ina219_read, &read);
  SENT(1);
  i2c_busy = 2;
  REPLY(0x61, 0xAB);
  run(2);
  assert(mock.i2c_tx.len == 0);
  run(2);
  SENT(2);
  assert(read.result.ok && mock.i2c_addr == 0x40);
  CLOSE(read.result.value.shuntVolts, -0.01f);
  CLOSE(read.result.value.busVolts, 12.5f);
  CLOSE(read.result.value.currentAmps, -0.1f);
  CLOSE(read.result.value.powerWatts, -1.25f);
  i2c_busy = 255;
  start(ina219_read, &blocked);
  run(99);
  assert(!blocked.result.error);
  run(1);
  assert(blocked.result.error == PANIO_SYM_timeout && !mock.i2c_tx.len);
}

static panio_ads1115_t converter = {.address = 0x48, .range_mv = 4096};
TASK(ads1115_read, converter)

static void check_conversion(uint8_t high, uint8_t low, float volts) {
  panio_ads1115_op_t op = {.channel = 2};
  REPLY(0x63, 0x83);
  start(ads1115_read, &op);
  run(9);
  SENT(1, 0xE3, 0x83);
  run(1);
  SENT(1);
  REPLY(0xE3, 0x83);
  run(2);
  SENT(1);
  REPLY(high, low);
  run(2);
  SENT(0);
  assert(op.result.ok && mock.i2c_addr == 0x48);
  CLOSE(op.result.value, volts);
}

static void check_converter(void) {
  reset();
  check_conversion(0x80, 0, -4.096f);
  check_conversion(0xFF, 0xFF, -0.000125f);
  check_conversion(0x7F, 0xFF, 4.095875f);
  panio_ads1115_op_t bad = {.channel = 4}, first = {0}, second = {.channel = 1};
  start(ads1115_read, &bad);
  assert(bad.result.error == PANIO_SYM_invalid_channel);
  converter.range_mv = 256;
  REPLY(0, 0);
  start(ads1115_read, &first);
  start(ads1115_read, &second);
  run(17);
  assert(first.result.error == PANIO_SYM_timeout);
  SENT(1, 0xCB, 0x83, 1, 1, 1, 1, 1, 0xDB, 0x83);
  REPLY(0x80, 0);
  run(12);
  assert(second.result.ok);
  CLOSE(second.result.value, -0.256f);
}

static panio_pca9685_t pwm = {.address = 0x40, .freq_hz = 50};
TASK(pca9685_init, pwm)
TASK(pca9685_set_duty, pwm)
TASK(pca9685_set_pulse_us, pwm)

static void check_pwm(void) {
  reset();
  panio_pca9685_op_t init = {0}, pulse = {.channel = 3, .us = 2400}, invalid = {.channel = 16};
  start(pca9685_set_duty, &init);
  assert(init.result.error == PANIO_SYM_not_initialized);
  init = (panio_pca9685_op_t){0};
  start(pca9685_init, &init);
  run(4);
  SENT(0, 0x30, 0xFE, 121, 0, 0x20);
  run(1);
  SENT(0, 0xA0);
  run(1);
  assert(init.result.ok);
  start(pca9685_set_duty, &invalid);
  assert(invalid.result.error == PANIO_SYM_invalid_channel);
  const float duty[] = {NAN, 0.00001f, 1.0f/4096, 0.75f, 4095.0f/4096, 0.99999f};
  for (size_t i = 0; i < sizeof duty / sizeof *duty; i++) {
    panio_pca9685_op_t op = {.duty = duty[i]};
    start(pca9685_set_duty, &op);
    run(1);
    assert(op.result.ok);
  }
  SENT(6,0,0,0,16, 6,0,0,0,16, 6,0,0,1,0, 6,0,0,0,12, 6,0,0,255,15, 6,0,16,0,0);
  start(pca9685_set_pulse_us, &pulse);
  run(1);
  SENT(18, 0, 0, 0xEC, 1);
  assert(pulse.result.ok);

  pwm.freq_hz = 51;
  init = (panio_pca9685_op_t){0};
  start(pca9685_init, &init);
  run(6);
  SENT(0, 0x30, 0xFE, 119, 0, 0x20, 0, 0xA0);
  pulse = (panio_pca9685_op_t){.us = 1020};
  start(pca9685_set_pulse_us, &pulse);
  run(1);
  SENT(6, 0, 0, 213, 0);
  pulse = (panio_pca9685_op_t){.us = 65535};
  start(pca9685_set_pulse_us, &pulse);
  run(1);
  SENT(6, 0, 16, 0, 0);
}

static panio_bme280_t bme = {.address = 0x76, .ready = true};
TASK(bme280_init, bme)
TASK(bme280_read, bme)

static void check_bme(void) {
  reset();
  panio_bme280_op_t init = {0}, read = {0};
  i2c_busy = 2;
  REPLY(0x60);
  start(bme280_init, &init);
  run(1);
  assert(mock.i2c_tx.len == 0);
  run(1);
  SENT(0xD0);
  start(bme280_read, &read);
  assert(*pending_tx == 0xD0);
  const int16_t words[] = {28009,25654,50,(int16_t)39145,-10750,3024,5667,-120,-7,15500,-14600,6000};
  memcpy(mock.i2c_reply, words, sizeof words);
  mock.i2c_reply[25] = 75;
  run(1);
  REPLY(0x78, 0x01, 0, 0x11, 0x2E, 0x03, 30);
  run(1);
  i2c_busy = 1;
  run(2);
  /* The settings come from flash. */
  SENT(0x88, 0xE1, 0x0B, 0xFF, 0x0D, 0xFE, 0x0A, 0xBF, 0x0B, 0xD8);
  REPLY(0x4F, 0xCA, 0, 0x81, 0x32, 0x70, 0x76, 0x49);
  run(12);
  SENT(0xF7);
  assert(init.result.ok && read.reading.ok);
  assert(fabsf(read.reading.value.temperatureC - 24.79f) < 0.01f);
  assert(fabsf(read.reading.value.pressurePa - 100660.0f) < 5);
  assert(fabsf(read.reading.value.humidityPct - 68.67f) < 0.01f);
}

static panio_ina226_t monitor = {.address = 0x44, .shunt_ohms = 0.002f};
TASK(ina226_read, monitor)

static void check_monitor(void) {
  reset();
  panio_ina226_op_t absent = {0}, first = {0}, next = {0};
  mock.i2c_result = PANIO_ERR_NACK;
  start(ina226_read, &absent);
  run(1);
  assert(absent.result.error == PANIO_SYM_nack && !monitor.state);
  mock.i2c_result = PANIO_OK;
  mock.i2c_tx.len = 0;
  start(ina226_read, &first);
  run(4);
  SENT(0, 0x41, 0x27);
  REPLY(0xFC, 0x18);
  run(1);
  SENT(1);
  REPLY(0xA5, 0x80);
  run(2);
  SENT(2);
  assert(first.result.ok && mock.i2c_addr == 0x44);
  CLOSE(first.result.value.shuntVolts, -0.0025f);
  CLOSE(first.result.value.busVolts, 12);
  CLOSE(first.result.value.currentAmps, -1.25f);
  CLOSE(first.result.value.powerWatts, -15);
  start(ina226_read, &next);
  run(2);
  SENT(1, 2);
  assert(next.result.ok);
}

/* Reads that start before the first conversion is done wait for it, or configure the chip themselves
 * when that failed. */
static void check_monitor_start(void) {
  reset();
  monitor.state = 0;
  panio_ina226_op_t lost = {0}, first = {0}, late = {0};
  mock.i2c_result = PANIO_ERR_NACK;
  start(ina226_read, &lost);
  mock.i2c_result = PANIO_OK;
  start(ina226_read, &first);
  run(2);
  assert(lost.result.error == PANIO_SYM_nack);
  start(ina226_read, &late);
  run(3);
  SENT(0, 0x41, 0x27, 0, 0x41, 0x27);
  REPLY(0x25, 0x80);
  run(10);
  assert(first.result.ok && late.result.ok && mock.i2c_tx.len == 4);
  CLOSE(first.result.value.currentAmps, 12);
  CLOSE(late.result.value.busVolts, 12);
}

static void check_invalid_shunts(void) {
  reset();
  const float shunts[] = {0, -0.1f, NAN, INFINITY};
  REPLY(0x25, 0x80);
  for (size_t i = 0; i < sizeof shunts / sizeof *shunts; i++) {
    panio_ina226_op_t read = {0};
    monitor.shunt_ohms = shunts[i];
    start(ina226_read, &read);
    run(2);
    assert(read.result.ok && !read.result.value.currentAmps && !read.result.value.powerWatts);
    CLOSE(read.result.value.busVolts, 12);
  }
}

static panio_ina3221_t triple = {.address = 0x41, .shunt_ohms = {0.1f, 0.1f, 0.01f}};
TASK(ina3221_read, triple)

static void check_triple_start(void) {
  reset();
  triple.state = 0;
  triple.shunt_ohms[1] = 0;
  panio_ina3221_op_t first = {.channel = 1}, second = {.channel = 2};
  start(ina3221_read, &first);
  start(ina3221_read, &second);
  run(9);
  SENT(0, 0x71, 0x27);
  REPLY(0x2E, 0xE0);
  run(10);
  assert(first.result.ok && second.result.ok && mock.i2c_tx.len == 4);
  CLOSE(first.result.value.currentAmps, 0.6f);
  CLOSE(second.result.value.busVolts, 12);
  assert(!second.result.value.currentAmps && !second.result.value.powerWatts);
}

static void check_triple(void) {
  reset();
  panio_ina3221_op_t low = {.channel = 0}, high = {.channel = 4};
  panio_ina3221_op_t third = {.channel = 3}, first = {.channel = 1};
  start(ina3221_read, &low);
  start(ina3221_read, &high);
  assert(low.result.error == PANIO_SYM_invalid_channel && !low.result.ok);
  assert(high.result.error == PANIO_SYM_invalid_channel && !mock.i2c_tx.len);
  start(ina3221_read, &third);
  run(9);
  SENT(0, 0x71, 0x27);
  REPLY(0xFC, 0xE7);
  run(1);
  SENT(5);
  REPLY(0x2E, 0xE7);
  run(2);
  SENT(6);
  assert(third.result.ok && mock.i2c_addr == 0x41);
  CLOSE(third.result.value.shuntVolts, -0.004f);
  CLOSE(third.result.value.busVolts, 12);
  CLOSE(third.result.value.currentAmps, -0.4f);
  CLOSE(third.result.value.powerWatts, -4.8f);
  start(ina3221_read, &first);
  run(2);
  SENT(1, 2);
  assert(first.result.ok);
}

static panio_mt6701_t knob = {.address = 0x06};
static panio_as5600_t joint = {.address = 0x36};
TASK(mt6701_read, knob)
TASK(as5600_read, joint)

static void check_angles(void) {
  reset();
  panio_mt6701_op_t half = {0}, full = {0};
  panio_as5600_op_t weak = {0}, strong = {0}, lost = {0};
  REPLY(0x80, 0x07);
  i2c_busy = 1;
  start(mt6701_read, &half);
  run(2);
  SENT(3);
  assert(half.result.ok && half.result.value.raw == 8193 && mock.i2c_addr == 0x06);
  CLOSE(half.result.value.degrees, 180.02197f);
  REPLY(0xFF, 0xFF);
  start(mt6701_read, &full);
  run(1);
  SENT(3);
  assert(full.result.value.raw == 16383 && full.result.value.degrees < 360);
  REPLY(0x30, 0xFC, 0x00);
  start(as5600_read, &weak);
  run(1);
  SENT(0x0B);
  assert(weak.result.ok && weak.result.value.raw == 3072 && mock.i2c_addr == 0x36);
  CLOSE(weak.result.value.degrees, 270);
  assert(weak.result.value.magnetDetected && weak.result.value.magnetTooWeak);
  assert(!weak.result.value.magnetTooStrong);
  REPLY(0x08, 0x0F, 0xFF);
  start(as5600_read, &strong);
  run(1);
  assert(strong.result.value.raw == 4095 && strong.result.value.magnetTooStrong);
  assert(!strong.result.value.magnetDetected && !strong.result.value.magnetTooWeak);
  mock.i2c_result = PANIO_ERR_NACK;
  start(as5600_read, &lost);
  run(1);
  assert(!lost.result.ok && lost.result.error == PANIO_SYM_nack);
}
`;

const STASH = String.raw`
enum { OLED_TX = 73 };
static uint8_t oled_pixels[1024], oled_tx[129];
static panio_ssd1306_t oled = {.canvas = {oled_pixels, 72, 40, true}, .tx = oled_tx, .address = 0x3C};
TASK(ssd1306_init, oled)
TASK(ssd1306_flush, oled)
TASK(ssd1306_set_contrast, oled)
TASK(ssd1306_set_display_on, oled)

static void init_oled(int16_t width, int16_t height) {
  panio_ssd1306_op_t op = {0};
  oled.canvas.width = width;
  oled.canvas.height = height;
  start(ssd1306_init, &op);
  run(1);
  assert(op.result.ok);
}

static void check_oled(void) {
  reset();
  init_oled(72, 40);
  SENT(0, 0xAE, 0xD5, 0x80, 0xA8, 39, 0xD3, 0, 0x40, 0x8D, 0x14, 0x20, 0, 0xA1, 0xC8, 0xDA, 0x12,
       0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0x2E, 0xAD, 0x30, 0xAF);
  init_oled(128, 64);
  SENT(0, 0xAE, 0xD5, 0x80, 0xA8, 63, 0xD3, 0, 0x40, 0x8D, 0x14, 0x20, 0, 0xA1, 0xC8, 0xDA, 0x12,
       0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0x2E, 0xAF);
  init_oled(128, 32);
  SENT(0, 0xAE, 0xD5, 0x80, 0xA8, 31, 0xD3, 0, 0x40, 0x8D, 0x14, 0x20, 0, 0xA1, 0xC8, 0xDA, 0x02,
       0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0x2E, 0xAF);
  oled.canvas.width = 72;
  oled.canvas.height = 40;
  panio_ssd1306_op_t flush = {0}, contrast = {.value = 9}, on = {.on = true};
  start(ssd1306_flush, &flush);
  run(1);
  const uint8_t window[] = {0, 0x21, 28, 99, 0x22, 0, 4, 0x40};
  assert(!memcmp(mock.i2c_tx.bytes, window, sizeof window));
  run(5);
  assert(flush.result.ok && mock.i2c_tx.len == 7 + 5 * OLED_TX);
  mock.i2c_tx.len = 0;
  start(ssd1306_set_contrast, &contrast);
  run(1);
  start(ssd1306_set_display_on, &on);
  run(1);
  SENT(0, 0x81, 9, 0, 0xAF);
}

static void check_oled_on_busy_bus(void) {
  reset();
  panio_ssd1306_op_t init = {0}, flush = {0}, lost = {0};
  i2c_busy = 2;
  start(ssd1306_init, &init);
  run(3);
  assert(init.result.ok && mock.i2c_tx.len == 29);
  mock.i2c_tx.len = 0;
  start(ssd1306_flush, &flush);
  i2c_busy = 2;
  run(20);
  assert(flush.result.ok && mock.i2c_tx.len == 7 + 5 * OLED_TX);
  i2c_busy = 255;
  start(ssd1306_flush, &lost);
  run(100);
  assert(lost.result.error == PANIO_SYM_timeout && !oled.busy);
}

/* The transmit buffer belongs to the flush until its last page is out. */
static void check_oled_takes_turns(void) {
  reset();
  const uint8_t window[] = {0, 0x21, 28, 99, 0x22, 0, 4};
  panio_ssd1306_op_t flush = {0}, contrast = {.value = 9};
  start(ssd1306_flush, &flush);
  start(ssd1306_set_contrast, &contrast);
  assert(!memcmp(oled_tx, window, sizeof window));
  run(20);
  assert(flush.result.ok && contrast.result.ok);
  assert(mock.i2c_tx.len == 7 + 5 * OLED_TX + 3);
  assert(mock.i2c_tx.bytes[7 + 5 * OLED_TX + 1] == 0x81);
}

#ifdef PANIO_SPI_DEV_SHARED_BUS
enum { RAW_BUS = 0 };
#else
enum { RAW_BUS = 1 };
#endif
enum { LCD_WIDTH = 3, LCD_HEIGHT = 20, LCD_BYTES = LCD_WIDTH * LCD_HEIGHT * 2 };
static uint8_t lcd_pixels[LCD_BYTES];
static panio_gc9a01_t lcd = {.canvas = {lcd_pixels, LCD_WIDTH, LCD_HEIGHT, false},
                             .freq_hz = 40000000, .sck = 18, .mosi = 19,
                             .cs = LCD_CS, .dc = LCD_DC, .rst = LCD_RST};
TASK(gc9a01_init, lcd)
TASK(gc9a01_flush, lcd)

static uint8_t raw_out[4], raw_in[4];
static panio_spi_dev_t raw_spi = {.tx_buf = raw_out, .rx_buf = raw_in, .buf_cap = 4,
                                  .freq_hz = 1000000, .bus = RAW_BUS, .sck = 18, .mosi = 19,
                                  .miso = 16, .cs = RAW_CS, .mode = 3};
TASK(spi_dev_write, raw_spi)
TASK(spi_dev_transfer, raw_spi)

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

static void check_lcd_init(void) {
  reset();
  panio_gc9a01_attach(&lcd);
  assert(spi[0].cs == LCD_CS && spi[0].mode == 0 && spi[0].hz == 40000000);
  assert(spi[0].miso == PANIO_PIN_NONE);
  panio_gc9a01_op_t init = {0};
  mock.levels[LCD_RST] = true;
  start(gc9a01_init, &init);
  assert(!mock.levels[LCD_RST]);
  run(10);
  assert(mock.levels[LCD_RST]);
  run(119);
  assert(!wire_len);
  run(500);
  assert(init.result.ok);
  const uint16_t first[] = {0x1EF, 0x1EB, 0x14, 0x1FE, 0x1EF, 0x1EB, 0x14, 0x184, 0x40};
  assert(!memcmp(wire, first, sizeof first));
  const uint16_t last[] = {0x198, 0x3E, 7, 0x135, 0, 0x121, 0x111, 0x129};
  assert(!memcmp(&wire[wire_len - 8], last, sizeof last));
  check_args(0x36, 1, 0x48);
  check_args(0x3A, 1, 0x05);
  check_args(0x90, 4, 0x08);
  check_args(0xF1, 6, 0x6F);
  check_args(0x70, 9, 0x03);
  check_args(0x62, 12, 0x70);
  check_args(0x66, 10, 0x00);
  check_args(0x67, 10, 0x98);
  assert(wire_ms[wire_len - 1] - wire_ms[wire_len - 2] >= 120);
}

static void check_lcd_settles(void) {
  reset();
  panio_gc9a01_attach(&lcd);
  panio_gc9a01_op_t init = {0};
  start(gc9a01_init, &init);
  while (!wire_len || wire[wire_len - 1] != 0x129) run(1);
  run(20);
  assert(!init.result.ok);
  run(1);
  assert(init.result.ok);
}

/* Two flushes and two raw transfers start at once; on a shared bus they take turns. */
static void check_spi(void) {
  reset();
  panio_gc9a01_attach(&lcd);
  if (RAW_BUS != 0) assert(panio_spi_dev_init(&raw_spi) == PANIO_OK);
  for (uint8_t i = 0; i < LCD_BYTES; i++) lcd_pixels[i] = i;
  uint8_t sent[] = {1, 2, 3}, more[] = {4, 5, 6, 7}, back[4] = {0};
  panio_gc9a01_op_t flush = {0}, again = {0};
  panio_spi_dev_op_t write = {.tx = sent, .len = 3}, swap = {.tx = more, .rx = back, .len = 4};
  panio_spi_dev_op_t empty = {.tx = sent}, large = {.tx = sent, .len = 5};
  start(gc9a01_flush, &flush);
  start(gc9a01_flush, &again);
  start(spi_dev_write, &write);
  start(spi_dev_transfer, &swap);
  start(spi_dev_write, &empty);
  start(spi_dev_write, &large);
  assert(empty.result.ok && large.result.error == PANIO_SYM_buffer_overflow);
  memset(sent, 0, sizeof sent);
  run(60);
  assert(flush.result.ok && again.result.ok && write.result.ok && swap.result.ok);
  assert(spi[RAW_BUS].cs == RAW_CS || RAW_BUS == 0);
  assert(!memcmp(back, more, sizeof more) && raw_tx.len == 7);
  uint16_t frame[11 + LCD_BYTES] = {0x12A, 0, 0, 0, LCD_WIDTH - 1,
                                    0x12B, 0, 0, 0, LCD_HEIGHT - 1, 0x12C};
  for (uint8_t i = 0; i < LCD_BYTES; i++) frame[11 + i] = i;
  assert(wire_len == 2 * (11 + LCD_BYTES) && wire_calls == 2 * 7);
  assert(!memcmp(wire, frame, sizeof frame));
  assert(!memcmp(&wire[11 + LCD_BYTES], frame, sizeof frame));
}

static uint8_t i2c_out[4], i2c_in[4];
static panio_i2c_dev_t raw_i2c = {.tx_buf = i2c_out, .rx_buf = i2c_in, .buf_cap = 4, .address = 0x23};
TASK(i2c_dev_write, raw_i2c)
TASK(i2c_dev_read, raw_i2c)
TASK(i2c_dev_write_read, raw_i2c)
TASK(i2c_dev_read_reg, raw_i2c)
TASK(i2c_dev_write_reg, raw_i2c)

static void check_raw_i2c(void) {
  reset();
  uint8_t in[4] = {0}, both[2] = {0};
  const uint8_t out[] = {0x10, 0x20, 0x30, 0x40, 0x50};
  panio_i2c_dev_op_t write = {.tx = out, .tx_len = 3}, read = {.rx = in, .rx_len = 4};
  panio_i2c_dev_op_t swap = {.tx = out, .tx_len = 1, .rx = both, .rx_len = 2};
  panio_i2c_dev_op_t large = {.tx = out, .tx_len = 5};
  REPLY(9, 8, 7, 6);
  start(i2c_dev_write, &write);
  start(i2c_dev_read, &read);
  start(i2c_dev_write_read, &swap);
  start(i2c_dev_write, &large);
  assert(large.result.error == PANIO_SYM_buffer_overflow);
  SENT(0x10, 0x20, 0x30);
  assert(raw_i2c.busy && !write.result.ok);
  run(10);
  SENT(0x10);
  assert(write.result.ok && read.result.ok && swap.result.ok && mock.i2c_addr == 0x23);
  assert(!memcmp(in, mock.i2c_reply, 4) && both[0] == 9 && both[1] == 8);
  panio_i2c_reg_op_t get = {.reg = 0x0F}, set = {.reg = 0x20, .value = 0x7F};
  start(i2c_dev_read_reg, &get);
  run(1);
  SENT(0x0F);
  assert(get.byte.ok && get.byte.value == 9);
  start(i2c_dev_write_reg, &set);
  run(1);
  SENT(0x20, 0x7F);
  assert(set.result.ok);
  mock.i2c_result = PANIO_ERR_NACK;
  get = (panio_i2c_reg_op_t){0};
  write = (panio_i2c_dev_op_t){.tx = out, .tx_len = 1};
  start(i2c_dev_read_reg, &get);
  start(i2c_dev_write, &write);
  run(1);
  assert(!get.byte.ok && get.byte.error == PANIO_SYM_nack);
  assert(write.result.error == PANIO_SYM_nack && !raw_i2c.busy);
}

static void check_empty_transfers(void) {
  reset();
  const uint8_t out[] = {1, 2};
  uint8_t back[1] = {0};
  panio_i2c_dev_op_t write = {.tx = out, .tx_len = 2}, none = {0};
  panio_spi_dev_op_t swap = {.rx = back};
  start(i2c_dev_write, &write);
  start(i2c_dev_write_read, &none);
  start(spi_dev_transfer, &swap);
  assert(none.result.ok && swap.result.ok && !raw_tx.len);
  assert(raw_i2c.busy && !write.result.ok);
  run(1);
  assert(write.result.ok && !raw_i2c.busy);
}

static void check_flash_transfers(void) {
  reset();
  static const uint8_t table[] PANIO_PROGMEM = {0x01, 0x82, 0xFF};
  const uint8_t inverted[] = {0xFE, 0x7D, 0x00};
  panio_i2c_dev_op_t write = {.tx = table, .tx_len = 3, .tx_flash = true};
  panio_spi_dev_op_t shift = {.tx = table, .len = 3, .tx_flash = true};
  start(i2c_dev_write, &write);
  start(spi_dev_write, &shift);
  run(1);
  assert(write.result.ok && shift.result.ok);
  SENT(0xFE, 0x7D, 0x00);
  assert(raw_tx.len == 3 && !memcmp(raw_tx.bytes, inverted, sizeof inverted));
}

/* What a transfer sends is what the app passed to it, however long the bus stays busy. */
static void check_queued_transfers(void) {
  reset();
  uint8_t out[] = {1, 2, 3};
  panio_i2c_dev_op_t write = {.tx = out, .tx_len = 3};
  panio_spi_dev_op_t shift = {.tx = out, .len = 3};
  i2c_busy = 2;
  spi[RAW_BUS].busy_until = 2;
  start(i2c_dev_write, &write);
  start(spi_dev_write, &shift);
  memset(out, 0, sizeof out);
  run(4);
  assert(write.result.ok && shift.result.ok && !raw_i2c.busy && !raw_spi.busy);
  SENT(1, 2, 3);
  assert(raw_tx.len == 3 && raw_tx.bytes[0] == 1 && raw_tx.bytes[2] == 3);
}

static void check_refused_transfers(void) {
  reset();
  const uint8_t out[] = {1};
  panio_i2c_dev_op_t lost = {.tx = out, .tx_len = 1}, queued = lost, next = lost;
  panio_spi_dev_op_t stuck = {.tx = out, .len = 1};
  i2c_busy = 255;
  spi[RAW_BUS].busy_until = 200;
  start(i2c_dev_write, &lost);
  start(spi_dev_write, &stuck);
  run(50);
  start(i2c_dev_write, &queued);
  run(50);
  assert(lost.result.error == PANIO_SYM_timeout && stuck.result.error == PANIO_SYM_timeout);
  assert(!raw_spi.busy);
  i2c_busy = 0;
  run(2);
  assert(queued.result.ok && !raw_i2c.busy);
  start(i2c_dev_write, &next);
  run(1);
  assert(next.result.ok);
}

static uint8_t edges[4], edge_count;
static void on_edge(bool level) { edges[edge_count++] = level; }

static void check_gpio(void) {
  reset();
  panio_digital_out_t relay = {.pin = 6};
  panio_digital_out_init(&relay, true);
  assert(mock.levels[6] && panio_digital_out_value(&relay));
  panio_digital_out_low(&relay);
  assert(!mock.levels[6] && !panio_digital_out_value(&relay));
  panio_digital_out_toggle(&relay);
  assert(mock.levels[6] && panio_digital_out_value(&relay));
  panio_digital_out_write(&relay, false);
  assert(!mock.levels[6]);
  panio_digital_out_high(&relay);
  assert(mock.levels[6]);
  panio_digital_in_t door = {.rt = &rt, .pin = 7, .emit = on_edge, .active_low = true},
                     quiet = {.pin = 8};
  panio_digital_in_init(&door, PANIO_GPIO_PULL_UP);
  panio_digital_in_init(&quiet, PANIO_GPIO_PULL_NONE);
  assert(panio_digital_in_read(&door) && !panio_digital_in_read(&quiet));
  assert(!panio_digital_in_active(&door) && !panio_digital_in_active(&quiet));
  mock_gpio_edge(7, false);
  mock_gpio_edge(8, true);
  run(0);
  assert(!panio_digital_in_read(&door) && panio_digital_in_read(&quiet));
  assert(panio_digital_in_active(&door) && panio_digital_in_active(&quiet));
  mock_gpio_edge(7, true);
  run(0);
  assert(!panio_digital_in_active(&door));
  assert(edge_count == 2 && edges[0] == 0 && edges[1] == 1);
}

static panio_hx711_t scale = {.dout = CELL_DOUT, .sck = CELL_SCK, .gain_pulses = 1, .scale = 1};
TASK(hx711_read_raw, scale)
TASK(hx711_read, scale)
TASK(hx711_tare, scale)

static void convert(uint32_t code) {
  cell.code = code;
  cell.pulses = 0;
  mock.levels[CELL_DOUT] = false;
}

static void check_code(uint32_t code, int32_t expected) {
  panio_hx711_op_t op = {0};
  start(hx711_read_raw, &op);
  run(50);
  assert(!op.raw.ok && !cell.pulses);
  convert(code);
  run(5);
  assert(op.raw.ok && op.raw.value == expected && cell.pulses == 25);
  cell.pulses = 0;
}

static void check_scale(void) {
  reset();
  cell.pulses = 0;
  panio_hx711_init(&scale);
  check_code(0x800000, -8388608);
  check_code(0x7FFFFF, 8388607);
  check_code(0xFFFFFF, -1);
  check_code(0x000001, 1);
  panio_hx711_op_t tare = {.samples = 2}, weight = {0}, missing = {0};
  start(hx711_tare, &tare);
  convert(100);
  run(5);
  assert(!tare.result.ok);
  convert(201);
  run(5);
  assert(tare.result.ok && scale.offset == 150);
  panio_hx711_set_scale(&scale, -2);
  convert(250);
  start(hx711_read, &weight);
  assert(weight.weight.ok);
  CLOSE(weight.weight.value, -50);
  panio_hx711_set_offset(&scale, -10);
  assert(scale.offset == -10);
  start(hx711_read, &missing);
  run(499);
  assert(!missing.weight.error);
  run(1);
  assert(missing.weight.error == PANIO_SYM_timeout && !missing.weight.ok);
}

static void check_invalid_scales(void) {
  reset();
  panio_hx711_init(&scale);
  const float invalid[] = {0, NAN, INFINITY, -INFINITY};
  panio_hx711_set_scale(&scale, -2);
  for (size_t i = 0; i < sizeof invalid / sizeof *invalid; i++) {
    panio_hx711_set_scale(&scale, invalid[i]);
    assert(scale.scale == -2);
    panio_hx711_op_t weight = {0};
    scale.scale = invalid[i];
    convert(250);
    start(hx711_read, &weight);
    assert(weight.weight.ok && weight.weight.value == 0);
    scale.scale = -2;
  }
}

/* The chip converts at its previous gain until a read selects the next one. */
static void check_gain(void) {
  reset();
  scale.gain_pulses = 3;
  scale.gain_set = false;
  panio_hx711_init(&scale);
  panio_hx711_op_t first = {0}, next = {0};
  convert(11);
  start(hx711_read_raw, &first);
  assert(!first.raw.ok && cell.pulses == 27);
  convert(22);
  run(5);
  assert(first.raw.ok && first.raw.value == 22 && cell.pulses == 27);
  convert(33);
  start(hx711_read_raw, &next);
  assert(next.raw.ok && next.raw.value == 33);
}

static panio_ld2410c_t radar = {.baud = 256000, .tx = 0, .rx = 1};
TASK(ld2410c_read, radar)

#define FOOT 0x55, 0, 0xF8, 0xF7, 0xF6, 0xF5
#define FRAME(state, distance) 0xF4, 0xF3, 0xF2, 0xF1, 13, 0, 2, 0xAA, state, \
  (distance) & 0xFF, (distance) >> 8, 80, 0x2C, 0x01, 45, 0x90, 0x01, FOOT
#define FEED(...) do { \
  const uint8_t bytes[] = {__VA_ARGS__}; \
  memcpy(mock.uart_rx.bytes + mock.uart_rx.len, bytes, sizeof bytes); \
  mock.uart_rx.len += sizeof bytes; \
} while (0)

static panio_ld2410c_op_t sense(void) {
  panio_ld2410c_op_t op = {0};
  start(ld2410c_read, &op);
  run(8);
  assert(!radar.busy);
  return op;
}

static void check_radar(void) {
  reset();
  panio_ld2410c_init(&radar);
  panio_ld2410c_op_t split = {0}, waiting = {0};
  start(ld2410c_read, &split);
  start(ld2410c_read, &waiting);
  FEED(0x13, 0xF4, 0xF4, 0xF3, 0xF2, 0xF1, 13);
  run(3);
  FEED(0, 2, 0xAA, 3, 0x2C, 0x01, 80, 0x90, 0x01, 45, 0x2D, 0x01, 0x55, 0, 0xF8);
  run(3);
  assert(!split.result.ok);
  FEED(0xF7, 0xF6, 0xF5);
  run(3);
  assert(split.result.ok && !waiting.result.ok);
  assert(split.result.value.targetState == 3 && split.result.value.movingEnergy == 80);
  assert(split.result.value.movingDistanceCm == 300 && split.result.value.stationaryEnergy == 45);
  assert(split.result.value.stationaryDistanceCm == 400);
  assert(split.result.value.detectionDistanceCm == 301);
  FEED(FRAME(1, 150));
  run(3);
  assert(waiting.result.ok && waiting.result.value.movingDistanceCm == 150);
}

static void check_radar_resync(void) {
  reset();
  radar.len = 0;
  FEED(0xF4, 0xF3, 0xF2, 0xF1, 0xFF, 0xFF, FRAME(1, 151));
  assert(sense().result.value.movingDistanceCm == 151);
  FEED(0xF4, 0xF3, 0xF2, 0xF1, 30, 0, 2, 0xAA, FRAME(1, 152), FRAME(1, 153));
  assert(sense().result.value.movingDistanceCm == 153);
  FEED(0xF4, 0xF3, 0xF2, 0xF1, 13, 0, 3, 0xAA, 0, 0, 0, 0, 0, 0, 0, 0, 0, FOOT, FRAME(1, 154));
  assert(sense().result.value.movingDistanceCm == 154);
  FEED(0xF4, 0xF3, 0xF2, 0xF1, 35, 0, 1, 0xAA, 2, 0, 0, 0, 0x63, 0, 33, 0x63, 0, 8, 8,
       1, 2, 3, 4, 5, 6, 7, 8, 9, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, FOOT);
  panio_ld2410c_op_t engineering = sense();
  assert(engineering.result.ok && engineering.result.value.targetState == 2);
  assert(engineering.result.value.stationaryDistanceCm == 99);
  for (uint8_t i = 0; i < 9; i++) FEED(FRAME(1, 200 + i));
  assert(sense().result.value.movingDistanceCm == 208);
  uart_late_fault = PANIO_ERR_OVERRUN;
  FEED(0xF4, 0xF3, 0xF2, 0xF1, 13, 0, 2, FRAME(0, 0));
  panio_ld2410c_op_t overrun = sense();
  assert(overrun.result.ok && overrun.result.value.targetState == 0);
  uart_late_fault = PANIO_ERR_FRAMING;
  FEED(FRAME(1, 1));
  assert(sense().result.error == PANIO_SYM_framing);
  FEED(FRAME(1, 155));
  assert(sense().result.value.movingDistanceCm == 155);
}

/* Frames that lost their end, up to where a declared length would end with the next frame. */
static void check_radar_truncated(void) {
  reset();
  radar.len = 0;
  FEED(0xF4, 0xF3, 0xF2, 0xF1, 21, 0, 2, 0xAA, FRAME(1, 156));
  assert(sense().result.value.movingDistanceCm == 156);
  FEED(0xF4, 0xF3, 0xF2, 0xF1, 35, 0, 1, 0xAA, 2, FRAME(1, 157));
  assert(sense().result.value.movingDistanceCm == 157);
  FEED(0xF4, 0xF3, 0xF2, 0xF1, 35, 0, 1, 0xAA, 2, 0, 0, 0, 0x63, 0, 33, 0x63, 0, 8, 8, 1, 2, 3,
       FRAME(1, 158));
  assert(sense().result.value.movingDistanceCm == 158);
}

static void check_radar_full_buffer(void) {
  reset();
  radar.len = 0;
  FEED(FRAME(1, 159), FRAME(1, 160), 0, 0);
  assert(mock.uart_rx.len == sizeof radar.frame);
  panio_ld2410c_op_t full = {0};
  start(ld2410c_read, &full);
  run(1);
  assert(!radar.busy && full.result.ok && full.result.value.movingDistanceCm == 160);
}

int main(void) {
  check_adc();
  check_uart();
  check_lines();
  check_byte_after_overflow();
  check_uart_recovery();
  check_motors();
  check_buzzer();
  check_encoder();
  check_sonar();
  check_imu();
  check_clock();
  check_dates();
  check_meter();
  check_converter();
  check_pwm();
  check_bme();
  check_two_pin_motor();
  check_monitor();
  check_monitor_start();
  check_invalid_shunts();
  check_triple();
  check_triple_start();
  check_angles();
  check_oled();
  check_oled_on_busy_bus();
  check_oled_takes_turns();
  check_lcd_init();
  check_lcd_settles();
  check_spi();
  check_raw_i2c();
  check_empty_transfers();
  check_flash_transfers();
  check_queued_transfers();
  check_refused_transfers();
  check_gpio();
  check_scale();
  check_invalid_scales();
  check_gain();
  check_radar();
  check_radar_resync();
  check_radar_truncated();
  check_radar_full_buffer();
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
  await Bun.write(file, [TYPES, HARNESS, PERIPHERALS, CHIPS, STASH, extra].join("\n"));
  return file;
}

const SHARED_SPI = ["-DPANIO_GC9A01_SHARED_BUS", "-DPANIO_SPI_DEV_SHARED_BUS"];

test.each([
  ["separate SPI buses", []],
  ["a shared SPI bus", SHARED_SPI],
])(
  "C11 driver tasks on the runtime under ASan and UBSan with %s",
  async (_, defines) => {
    const dir = await mkdtemp(join(tmpdir(), "panio-drivers-"));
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

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;
test.skipIf(!avr)(
  "ATmega328P compiles every driver and exposes device and operation sizes",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "panio-avr-drivers-"));
    try {
      const tool = join(avr ?? "", "bin", "avr-");
      const object = join(dir, "drivers.o");
      const names = [...TYPES.matchAll(/\} panio_(\w+)_t;/gu)].map(([, name]) => name);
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
      console.log(
        "AVR SRAM (bytes)",
        Object.fromEntries(measured.map(([, bytes, name]) => [name, Number(bytes)])),
      );
      const tables = run([`${tool}objdump`, "-t", object]).matchAll(/(\S+)\s\S+ (PANIO_\w+)$/gmu);
      expect(Object.fromEntries([...tables].map(([, section, name]) => [name, section]))).toEqual({
        PANIO_GC9A01_INIT: ".progmem.data",
        PANIO_SSD1306_INIT: ".progmem.data",
      });
    } finally {
      await rm(dir, { recursive: true });
    }
  },
  30_000,
);

test("board declarations document hardware, bus routing and pin aliases for hover", () => {
  const nano = generateBoardDts(getBoard("arduino-nano"));
  expect(nano).toMatch(
    /\/\*\* .*atmega328p.*16 MHz.*2 KiB SRAM.*32 KiB flash.*1 core.*no supported wireless.*\*\/\n  export interface PanioBoard/u,
  );
  expect(nano).toMatch(/\/\*\* .*SDA A4.*SCL A5.*\*\/\n    readonly i2c0/u);
  expect(nano).toContain(
    "/** Alias of {@link board.pins.D13} (pin 13) · spi0.sck */\n      readonly LED",
  );
  expect(nano).toMatch(/\/\*\* .*LED.*spi0.sck.*\*\/\n      readonly D13/u);
  expect(generateBoardDts(getBoard("arduino-uno-v2"))).toContain("no supported wireless");
  const pico = generateBoardDts(getBoard("picow"));
  expect(pico).toContain("Wi-Fi, BLE");
  expect(pico).toMatch(/\/\*\* .*i2c0.sda.*spi0.miso.*uart1.tx.*\*\/\n      readonly GP4/u);
});

async function withBoardChecker<T>(
  files: readonly (readonly [string, string])[],
  use: (checker: Checker) => Promise<T>,
): Promise<T> {
  const api = new API();
  try {
    const snapshot = await api.createSnapshot({
      fileSystem: createFileSystemLayer([...files]),
      createPrograms: [
        {
          rootFiles: files.map(([name]) => name),
          compilerOptions: {
            noLib: true,
            target: ScriptTarget.ESNext,
            module: ModuleKind.Preserve,
            moduleResolution: ModuleResolutionKind.Bundler,
            types: [],
            noEmit: true,
          },
        },
      ],
    });
    try {
      const [program] = snapshot.operation.createdPrograms;
      return await use(program.getProject().checker);
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
  }
}

test("TypeScript quick info links a pin alias to its physical pin", async () => {
  const source = 'import { board } from "@0xp/panio/board"; board.pins.LED;';
  const boardDts = join(ROOT, "test/compiler/virtual/.panio/board.d.ts");
  const mainTs = join(ROOT, "test/compiler/virtual/main.ts");
  await withBoardChecker(
    [
      [boardDts, generateBoardDts(getBoard("arduino-nano"))],
      [mainTs, source],
    ],
    async (checker) => {
      const symbol = await checker.getSymbolAtPosition(mainTs, source.indexOf("LED"));
      expect(symbol).toBeDefined();
      expect(await symbol!.getDocumentationComment(checker)).toContain("board.pins.D13");
      const declaration = await symbol!.valueDeclaration?.resolve();
      const comment = declaration?.jsDoc?.[0]?.comment;
      const link = Array.isArray(comment) ? [...comment].find(isJSDocLinkLike) : undefined;
      expect(link?.name?.getText()).toBe("board.pins.D13");
      const target = link?.name && (await checker.getSymbolAtLocation(link.name));
      expect(target?.name).toBe("D13");
      const targetDeclaration = await target?.valueDeclaration?.resolve();
      expect<string | undefined>(targetDeclaration?.getSourceFile().fileName).toBe(boardDts);
    },
  );
});
