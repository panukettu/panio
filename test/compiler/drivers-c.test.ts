import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import ts from "ts5";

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
typedef struct { uint8_t pin; float volume; uint32_t generation; } panio_buzzer_t;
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
`;

const HARNESS = String.raw`
static panio_rt_t rt;
static uint8_t adc_busy, i2c_busy, pwm_busy;
static panio_err_t uart_fault;
static const uint8_t *pending_tx;
static uint32_t pwm_hz[MOCK_PINS];

static panio_err_t adc_read(uint8_t pin, uint8_t task, uint16_t *value) {
  if (!adc_busy) return panio_hal_adc_read_async(pin, task, value);
  adc_busy--;
  return PANIO_ERR_BUSY;
}

static panio_err_t transfer(uint8_t bus, uint8_t address, const uint8_t *tx, uint16_t n,
                            uint8_t *rx, uint16_t len, uint8_t task, panio_err_t *err) {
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
  pwm_hz[pin] = hz;
  return panio_hal_pwm_configure(pin, hz);
}

/* The mock supplies a fixed reply. Consume only what fit before the ring wrapped. */
static panio_err_t uart_read(uint8_t bus, uint8_t *rx, uint16_t cap, uint16_t *length,
                             uint8_t task, panio_err_t *err) {
  if (uart_fault != PANIO_OK) return uart_fault;
  panio_err_t status = panio_hal_uart_read_async(bus, rx, cap, length, task, err);
  if (status == PANIO_OK) {
    uint16_t used = mock.uart_rx.len < cap ? mock.uart_rx.len : cap;
    mock.uart_rx.len -= used;
    memmove(mock.uart_rx.bytes, mock.uart_rx.bytes + used, mock.uart_rx.len);
  }
  return status;
}

#define panio_hal_uart_read_async uart_read
#define panio_hal_adc_read_async adc_read
#define panio_hal_pwm_configure configure_pwm
#define panio_hal_i2c_write_read_async transfer
#define panio_hal_i2c_write_async(bus, addr, tx, n, task, err) \
  transfer(bus, addr, tx, n, NULL, 0, task, err)

#include "i2c.c"
#include "bme280.c"
#include "analog.c"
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

static void reset(void) {
  mock_reset(0);
  panio_rt_init(&rt);
  adc_busy = i2c_busy = pwm_busy = 0;
  uart_fault = PANIO_OK;
  memset(pwm_hz, 0, sizeof pwm_hz);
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
  assert(!mock.duty[4]);
  pwm_hz[4] = 0;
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

static panio_buzzer_t buzzer = {.pin = 4, .volume = 0.5f};
TASK(buzzer_beep, buzzer)

static void check_buzzer(void) {
  reset();
  panio_buzzer_op_t first = {.freq_hz = 440, .duration_ms = 5};
  panio_buzzer_op_t second = {.freq_hz = 220, .duration_ms = 0};
  start(buzzer_beep, &first);
  run(4);
  assert(pwm_hz[4] == 440 && mock.duty[4] == 16384);
  buzzer.volume = 2;
  panio_buzzer_tone(&buzzer, 880);
  run(1);
  assert(pwm_hz[4] == 880 && mock.duty[4] == 32768);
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
  SENT(0x88, 0xE1, 0xF4, 0, 0xF2, 1, 0xF5, 0x40, 0xF4, 0x27);
  REPLY(0x4F, 0xCA, 0, 0x81, 0x32, 0x70, 0x76, 0x49);
  run(12);
  SENT(0xF7);
  assert(init.result.ok && read.reading.ok);
  assert(fabsf(read.reading.value.temperatureC - 24.79f) < 0.01f);
  assert(fabsf(read.reading.value.pressurePa - 100660.0f) < 5);
  assert(fabsf(read.reading.value.humidityPct - 68.67f) < 0.01f);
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
  await Bun.write(file, [TYPES, HARNESS, PERIPHERALS, CHIPS, extra].join("\n"));
  return file;
}

test("C11 peripheral and sensor tasks on the runtime under ASan and UBSan", async () => {
  const dir = await mkdtemp(join(tmpdir(), "panio-drivers-"));
  try {
    const binary = join(dir, "drivers");
    run([
      "cc",
      ...FLAGS,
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
}, 30_000);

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

test("TypeScript quick info links a pin alias to its physical pin", () => {
  const source = 'import { board } from "@0xp/panio/board"; board.pins.LED;';
  const files = new Map([
    ["board.d.ts", generateBoardDts(getBoard("arduino-nano"))],
    ["main.ts", source],
  ]);
  const service = ts.createLanguageService({
    getCompilationSettings: () => ({ noLib: true }),
    getCurrentDirectory: () => "",
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    getScriptFileNames: () => [...files.keys()],
    getScriptVersion: () => "1",
    getScriptSnapshot: (name) => {
      const file = files.get(name);
      return file === undefined ? undefined : ts.ScriptSnapshot.fromString(file);
    },
    fileExists: (name) => files.has(name),
    readFile: (name) => files.get(name),
  });
  const info = service.getQuickInfoAtPosition("main.ts", source.indexOf("LED"));
  service.dispose();
  expect(info?.documentation).toContainEqual(
    expect.objectContaining({
      kind: "linkName",
      text: "board.pins.D13",
      target: expect.objectContaining({ fileName: "board.d.ts" }),
    }),
  );
});
