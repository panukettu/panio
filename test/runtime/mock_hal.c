#include "mock_hal.h"

#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  bool pending;
  uint32_t at_ms;
  panio_isr_event_t event;
  panio_err_t *out_err;
  panio_err_t err;
  uint16_t *out_value;
  uint16_t value;
} mock_irq_t;

mock_hal_t mock;

static mock_irq_t irqs[MOCK_IRQ_QUEUE];
static mock_irq_t before_sleep;
static panio_gpio_edge_t watched[MOCK_PINS];
static bool alarm_armed;
static uint32_t alarm_ms;
static uint32_t stop_ms;
static jmp_buf stopped;
static uint32_t irq_depth;

static void require(bool ok, const char *what) {
  if (ok) return;
  printf("FAIL mock_hal: %s\n", what);
  exit(1);
}

static bool reached(uint32_t now, uint32_t at_ms) { return (int32_t)(now - at_ms) >= 0; }

static void capture(mock_capture_t *into, const uint8_t *bytes, size_t len) {
  require(into->len + len <= MOCK_CAPTURE, "capture overflow");
  memcpy(&into->bytes[into->len], bytes, len);
  into->len = (uint16_t)(into->len + len);
}

/* ---- Virtual time & IRQs ---- */

static void schedule(mock_irq_t irq) {
  for (uint8_t i = 0; i < MOCK_IRQ_QUEUE; i++) {
    if (irqs[i].pending) continue;
    irqs[i] = irq;
    irqs[i].pending = true;
    return;
  }
  require(false, "irq queue full");
}

static panio_err_t complete(uint8_t task_id, panio_err_t *out_err, panio_err_t err) {
  schedule((mock_irq_t){.at_ms = mock.now_ms + 1,
                        .event = {.type = PANIO_EVENT_TASK_WAKE, .id = task_id},
                        .out_err = out_err,
                        .err = err});
  return PANIO_OK;
}

static panio_err_t complete_value(uint8_t task_id, uint16_t *out_value, uint16_t value,
                                  panio_err_t *out_err) {
  schedule((mock_irq_t){.at_ms = mock.now_ms + 1,
                        .event = {.type = PANIO_EVENT_TASK_WAKE, .id = task_id},
                        .out_err = out_err,
                        .out_value = out_value,
                        .value = value});
  return PANIO_OK;
}

static void raise_irq(mock_irq_t *irq) {
  irq->pending = false;
  if (irq->event.type == PANIO_EVENT_GPIO_EDGE) {
    mock_gpio_edge(irq->event.id, irq->event.arg0 != 0);
    return;
  }
  if (irq->out_err != NULL) *irq->out_err = irq->err;
  if (irq->out_value != NULL) *irq->out_value = irq->value;
  require(panio_rt_isr_push(irq->event), "task wake dropped");
}

static void raise_due_irqs(void) {
  if (alarm_armed && reached(mock.now_ms, alarm_ms)) alarm_armed = false;
  for (uint8_t i = 0; i < MOCK_IRQ_QUEUE; i++) {
    if (irqs[i].pending && reached(mock.now_ms, irqs[i].at_ms)) raise_irq(&irqs[i]);
  }
}

static uint32_t next_irq_ms(void) {
  uint32_t next = stop_ms + 1;
  if (alarm_armed && !reached(alarm_ms, next)) next = alarm_ms;
  for (uint8_t i = 0; i < MOCK_IRQ_QUEUE; i++) {
    if (irqs[i].pending && !reached(irqs[i].at_ms, next)) next = irqs[i].at_ms;
  }
  return next;
}

void mock_reset(uint32_t now_ms) {
  memset(&mock, 0, sizeof mock);
  memset(irqs, 0, sizeof irqs);
  memset(watched, 0, sizeof watched);
  before_sleep.pending = false;
  alarm_armed = false;
  irq_depth = 0;
  mock.now_ms = now_ms;
}

void mock_run_for(panio_rt_t *rt, uint32_t ms) {
  stop_ms = mock.now_ms + ms;
  if (setjmp(stopped) == 0) panio_rt_run(rt);
  irq_depth = 0;
}

void mock_busy_ms(uint32_t ms) {
  mock.now_ms += ms;
  raise_due_irqs();
}

void mock_gpio_edge(uint8_t pin, bool level) {
  mock.levels[pin] = level;
  panio_gpio_edge_t edge = level ? PANIO_GPIO_EDGE_RISE : PANIO_GPIO_EDGE_FALL;
  if (watched[pin] != edge && watched[pin] != PANIO_GPIO_EDGE_BOTH) return;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_GPIO_EDGE,
                                        .id = pin,
                                        .arg0 = level,
                                        .arg1 = (uint16_t)mock.now_ms});
}

void mock_gpio_edge_at(uint32_t at_ms, uint8_t pin, bool level) {
  schedule((mock_irq_t){.at_ms = at_ms,
                        .event = {.type = PANIO_EVENT_GPIO_EDGE, .id = pin, .arg0 = level}});
}

void mock_gpio_edge_before_sleep(uint8_t pin, bool level) {
  before_sleep = (mock_irq_t){
      .pending = true, .event = {.type = PANIO_EVENT_GPIO_EDGE, .id = pin, .arg0 = level}};
}

void panio_hal_init(void) {}
uint32_t panio_hal_now_ms(void) { return mock.now_ms; }
uint32_t panio_hal_now_us(void) { return mock.now_ms * 1000; }

void panio_hal_arm_alarm_ms(uint32_t target_ms) {
  alarm_ms = target_ms;
  alarm_armed = true;
}

void panio_hal_sleep_until_irq(void) {
  require(irq_depth == 1, "slept with IRQs unmasked");
  uint32_t next = next_irq_ms();
  if (!reached(stop_ms, next)) {
    mock.now_ms = stop_ms;
    longjmp(stopped, 1);
  }
  if (!reached(mock.now_ms, next)) mock.now_ms = next;
  raise_due_irqs();
}

uint32_t panio_hal_irq_save(void) {
  if (irq_depth == 0 && before_sleep.pending) raise_irq(&before_sleep);
  return irq_depth++;
}

void panio_hal_irq_restore(uint32_t state) { irq_depth = state; }

/* ---- Peripherals ---- */

void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  mock.levels[pin] = mode == PANIO_GPIO_INPUT && pull == PANIO_GPIO_PULL_UP;
}
bool panio_hal_gpio_read(uint8_t pin) { return mock.levels[pin]; }
void panio_hal_gpio_write(uint8_t pin, bool level) { mock.levels[pin] = level; }
void panio_hal_gpio_toggle(uint8_t pin) { mock.levels[pin] = !mock.levels[pin]; }
void panio_hal_gpio_watch_edge(uint8_t pin, panio_gpio_edge_t edge) { watched[pin] = edge; }

panio_err_t panio_hal_pwm_configure(uint8_t pin, uint32_t freq_hz) {
  return pin < MOCK_PINS && freq_hz > 0 ? PANIO_OK : PANIO_ERR_INVALID;
}
void panio_hal_pwm_set_duty_u16(uint8_t pin, uint16_t duty) { mock.duty[pin] = duty; }
void panio_hal_pwm_stop(uint8_t pin) { mock.duty[pin] = 0; }

panio_err_t panio_hal_adc_read_async(uint8_t pin, uint8_t task_id, uint16_t *out_value) {
  return complete_value(task_id, out_value, mock.adc[pin], NULL);
}

panio_err_t panio_hal_i2c_configure(uint8_t bus, uint8_t sda, uint8_t scl, uint32_t freq_hz) {
  return bus < 2 && sda != scl && freq_hz > 0 ? PANIO_OK : PANIO_ERR_INVALID;
}
panio_err_t panio_hal_i2c_write_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t tx_len,
                                      uint8_t task_id, panio_err_t *out_err) {
  return panio_hal_i2c_write_read_async(bus, addr, tx, tx_len, NULL, 0, task_id, out_err);
}
panio_err_t panio_hal_i2c_read_async(uint8_t bus, uint8_t addr, uint8_t *rx, uint16_t rx_len,
                                     uint8_t task_id, panio_err_t *out_err) {
  return panio_hal_i2c_write_read_async(bus, addr, NULL, 0, rx, rx_len, task_id, out_err);
}
panio_err_t panio_hal_i2c_write_read_async(uint8_t bus, uint8_t addr, const uint8_t *tx,
                                           uint16_t tx_len, uint8_t *rx, uint16_t rx_len,
                                           uint8_t task_id, panio_err_t *out_err) {
  if (bus > 1 || rx_len > sizeof mock.i2c_reply) return PANIO_ERR_INVALID;
  mock.i2c_addr = addr;
  if (tx_len > 0) capture(&mock.i2c_tx, tx, tx_len);
  if (rx_len > 0) memcpy(rx, mock.i2c_reply, rx_len);
  return complete(task_id, out_err, mock.i2c_result);
}

panio_err_t panio_hal_spi_configure(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck, uint8_t cs,
                                    uint32_t freq_hz, uint8_t mode) {
  bool pins_ok = mosi != miso && sck != cs;
  return bus < 2 && pins_ok && freq_hz > 0 && mode < 4 ? PANIO_OK : PANIO_ERR_INVALID;
}
panio_err_t panio_hal_spi_write_async(uint8_t bus, const uint8_t *tx, size_t len, uint8_t task_id,
                                      panio_err_t *out_err) {
  if (bus > 1) return PANIO_ERR_INVALID;
  capture(&mock.spi_tx, tx, len);
  return complete(task_id, out_err, PANIO_OK);
}
panio_err_t panio_hal_spi_transfer_async(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                         uint8_t task_id, panio_err_t *out_err) {
  memcpy(rx, tx, len);
  return panio_hal_spi_write_async(bus, tx, len, task_id, out_err);
}

panio_err_t panio_hal_uart_configure(uint8_t bus, uint8_t tx, uint8_t rx, uint32_t baud) {
  return bus < 2 && tx != rx && baud > 0 ? PANIO_OK : PANIO_ERR_INVALID;
}
panio_err_t panio_hal_uart_write_async(uint8_t bus, const uint8_t *tx, uint16_t tx_len,
                                       uint8_t task_id, panio_err_t *out_err) {
  if (bus > 1) return PANIO_ERR_INVALID;
  capture(&mock.uart_tx, tx, tx_len);
  return complete(task_id, out_err, PANIO_OK);
}
panio_err_t panio_hal_uart_read_async(uint8_t bus, uint8_t *rx, uint16_t cap, uint16_t *out_len,
                                      uint8_t task_id, panio_err_t *out_err) {
  if (bus > 1) return PANIO_ERR_INVALID;
  uint16_t len = mock.uart_rx.len < cap ? mock.uart_rx.len : cap;
  memcpy(rx, mock.uart_rx.bytes, len);
  return complete_value(task_id, out_len, len, out_err);
}
void panio_hal_uart_log(const char *msg) {
  capture(&mock.log, (const uint8_t *)msg, strlen(msg));
}

panio_err_t panio_hal_neopixel_write_async(uint8_t pin, const uint8_t *buf, uint16_t len,
                                           panio_neopixel_order_t order, uint8_t task_id) {
  if (pin >= MOCK_PINS || order > PANIO_NEOPIXEL_RGBW) return PANIO_ERR_INVALID;
  capture(&mock.neopixel_tx, buf, len);
  return complete(task_id, NULL, PANIO_OK);
}

/* ---- Dual-core: core 1 is a real host thread ---- */

#if PANIO_CORES > 1
#include <pthread.h>

_Thread_local uint8_t mock_core;
_Atomic uint32_t mock_notified[PANIO_CORES];
static pthread_t core1;

static void *core1_main(void *entry) {
  mock_core = 1;
  (*(void (**)(void))entry)();
  return NULL;
}

void panio_hal_core1_launch(void (*entry)(void)) {
  static void (*launched)(void);
  launched = entry;
  require(pthread_create(&core1, NULL, core1_main, &launched) == 0, "core 1 launch");
}

void mock_core1_join(void) { require(pthread_join(core1, NULL) == 0, "core 1 join"); }

void panio_hal_core_notify(uint8_t target_core) { mock_notified[target_core]++; }
uint8_t panio_hal_core_id(void) { return mock_core; }
#endif
