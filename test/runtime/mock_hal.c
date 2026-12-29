#define PANIO_BLE_RX_IMPLEMENTATION
#include "mock_hal.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
#include <arpa/inet.h>
#endif

#if PANIO_CORES > 1
#include <pthread.h>
#endif

typedef struct {
  bool pending;
  uint32_t at_ms;
  panio_isr_event_t event;
  panio_err_t *out_err;
  panio_err_t err;
  uint16_t *out_value;
  uint16_t value;
  void (*finish)(void); /* writes the results of a radio operation */
} mock_irq_t;

mock_hal_t mock;

static mock_irq_t irqs[MOCK_IRQ_QUEUE];
static mock_irq_t before_sleep;
static panio_gpio_edge_t watched[MOCK_PINS];
static bool alarm_armed;
static bool loses_alarm;
static uint32_t alarm_ms;
static uint32_t stop_ms;
static jmp_buf stopped;
static uint32_t irq_depth;
#if PANIO_CORES > 1
static pthread_t reset_thread; /* the thread whose stack mock.reset_jmp points into */
#endif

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

/* ---- Radio operations in flight ---- */

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
static struct {
  bool pending;
  char *rx_buf;
  uint16_t rx_cap;
  uint16_t *out_status;
  uint16_t *out_len;
  panio_wifi_err_t *out_err;
} wifi_op;

static void reset_wifi(void) {
  wifi_op.pending = false;
  mock.wifi.http_status = 200;
  mock.wifi.http_body = "ok";
  mock.wifi.rssi = -50;
  mock.wifi.power_save = true;
}
#endif

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
static panio_ble_err_t *start_adv_out_err; /* NULL while no start is in flight */
#endif

/* ---- Virtual time & IRQs ---- */

#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
typedef struct {
  char ip[16];
  uint16_t port, len;
} udp_packet_t;

typedef struct {
  uint8_t task_id;
  uint8_t *buf;
  uint16_t cap;
  uint16_t *len, *port;
  char *ip;
  panio_udp_err_t *err;
  bool timed;
  uint32_t due;
} udp_reader_t;

typedef struct {
  uint8_t *storage;
  uint16_t max_packet;
  uint8_t depth, tail, count;
  udp_packet_t packets[PANIO_UDP_MAX_QUEUE];
  udp_reader_t reader;
} udp_slot_t;

static udp_slot_t udp_slots[PANIO_UDP_MAX_SLOTS];

static void udp_wake(uint8_t id, panio_udp_err_t *out, panio_udp_err_t result) {
  *out = result;
  require(panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = id}),
          "UDP task wake dropped");
}

static void finish_udp(udp_reader_t *reader, panio_udp_err_t result) {
  udp_wake(reader->task_id, reader->err, result);
  *reader = (udp_reader_t){0};
}
#endif

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
typedef enum { TCP_IDLE, TCP_ACCEPT, TCP_RECV, TCP_SEND } tcp_action_t;

typedef struct {
  tcp_action_t action;
  uint8_t task_id;
  bool timed;
  uint32_t due;
  panio_tcp_err_t *err;
  uint8_t *rx;
  uint16_t *out_len;
  const uint8_t *tx;
  uint16_t size;
} tcp_op_t;

static tcp_op_t tcp_ops[PANIO_TCP_MAX_SLOTS];
static uint8_t tcp_slots;
static uint16_t tcp_port;

static void finish_tcp(uint8_t slot, panio_tcp_err_t result) {
  tcp_op_t *op = &tcp_ops[slot];
  if (op->action == TCP_IDLE) return;
  if (op->out_len && result != PANIO_TCP_OK) *op->out_len = 0;
  *op->err = result;
  uint8_t id = op->task_id;
  *op = (tcp_op_t){0};
  require(panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = id}),
          "TCP task wake dropped");
}

static void raise_tcp(uint8_t slot) {
  tcp_op_t *op = &tcp_ops[slot];
  if (!op->timed || !reached(mock.now_ms, op->due)) return;
  mock_tcp_t *tcp = &mock.tcp[slot];
  if (op->action == TCP_ACCEPT) {
    tcp->waiting = false;
    tcp->open = true;
  } else if (op->action == TCP_RECV) {
    mock_capture_t *rx = &tcp->rx;
    if (!rx->len) {
      finish_tcp(slot, PANIO_TCP_TIMEOUT);
      return;
    }
    uint16_t n = op->size < rx->len ? op->size : rx->len;
    memcpy(op->rx, rx->bytes, n);
    *op->out_len = n;
    rx->len -= n;
    memmove(rx->bytes, rx->bytes + n, rx->len);
  } else if (op->action == TCP_SEND && op->size) {
    capture(&tcp->tx, op->tx, op->size);
  }
  finish_tcp(slot, PANIO_TCP_OK);
}
#endif

#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER
typedef struct {
  uint32_t start_ms, due;
  uint8_t task_id;
  panio_err_t *out_err;
} stepper_op_t;

static stepper_op_t stepper_ops[PANIO_STEPPER_MAX_SLOTS];

static void finish_stepper(uint8_t slot, int32_t steps) {
  mock_stepper_t *stepper = &mock.steppers[slot];
  stepper->moving = false;
  stepper->position += steps;
  *stepper_ops[slot].out_err = PANIO_OK;
  require(panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE,
                                                .id = stepper_ops[slot].task_id}),
          "stepper task wake dropped");
}
#endif

#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
static struct {
  bool pending;
  uint8_t *dst;
  size_t cap;
  size_t *out_len;
  uint16_t *out_w, *out_h;
  panio_err_t *out_err;
} camera_op;
#endif

#if defined(PANIO_USE_SD) && PANIO_USE_SD
static struct {
  bool pending;
  panio_sd_fs_err_t (*run)(void);
  mock_sd_file_t *file;
  char path[MOCK_SD_PATH];
  uint32_t offset;
  uint8_t *buf;
  const uint8_t *data;
  size_t len;
  size_t *out_len;
  bool append;
  uint32_t *out_size;
  bool *out_is_dir;
  panio_sd_fs_err_t *out_err;
} sd_op;
#endif

#if defined(PANIO_USE_PULSE) && PANIO_USE_PULSE
static struct {
  bool pending;
  const uint16_t *tx;
  uint16_t *rx;
  uint16_t cap;
  uint16_t *out_count;
  panio_err_t *out_err;
} pulse_op;
#endif

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
static struct {
  bool pending;
  panio_ble_err_t (*run)(void);
  panio_ble_scan_result_t *found;
  uint8_t *out_count;
  uint8_t *buf;
  const uint8_t *data;
  uint16_t len;
  uint16_t *out_len;
  panio_ble_err_t *out_err;
} central_op;
#endif

#if defined(PANIO_USE_AUDIO) && PANIO_USE_AUDIO
typedef struct {
  bool pending;
  int16_t *in;
  const int16_t *out;
  uint16_t count;
  panio_err_t *out_err;
} audio_op_t;

static audio_op_t audio_ops[MOCK_AUDIO_SLOTS];
#endif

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
  if (irq->finish != NULL) irq->finish();
  require(panio_rt_isr_push(irq->event), "task wake dropped");
}

static void raise_due_irqs(void) {
  if (alarm_armed && reached(mock.now_ms, alarm_ms)) alarm_armed = false;
#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
  for (uint8_t i = 0; i < PANIO_UDP_MAX_SLOTS; i++) {
    udp_reader_t *reader = &udp_slots[i].reader;
    if (reader->timed && reached(mock.now_ms, reader->due)) finish_udp(reader, PANIO_UDP_TIMEOUT);
  }
#endif
#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
  for (uint8_t i = 0; i < tcp_slots; i++) raise_tcp(i);
#endif
#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    bool done = mock.steppers[i].moving && reached(mock.now_ms, stepper_ops[i].due);
    if (done) finish_stepper(i, mock.steppers[i].delta);
  }
#endif
  for (uint8_t i = 0; i < MOCK_IRQ_QUEUE; i++) {
    if (irqs[i].pending && reached(mock.now_ms, irqs[i].at_ms)) raise_irq(&irqs[i]);
  }
}

static uint32_t next_irq_ms(void) {
  uint32_t next = stop_ms + 1;
  if (alarm_armed && !reached(alarm_ms, next)) next = alarm_ms;
#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
  for (uint8_t i = 0; i < PANIO_UDP_MAX_SLOTS; i++) {
    udp_reader_t *reader = &udp_slots[i].reader;
    if (reader->timed && !reached(reader->due, next)) next = reader->due;
  }
#endif
#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
  for (uint8_t i = 0; i < tcp_slots; i++) {
    if (tcp_ops[i].timed && !reached(tcp_ops[i].due, next)) next = tcp_ops[i].due;
  }
#endif
#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    uint32_t due = stepper_ops[i].due;
    if (mock.steppers[i].moving && !reached(due, next)) next = due;
  }
#endif
  for (uint8_t i = 0; i < MOCK_IRQ_QUEUE; i++) {
    if (irqs[i].pending && !reached(irqs[i].at_ms, next)) next = irqs[i].at_ms;
  }
  return next;
}

static void reset_interrupts(void) {
#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
  camera_op.pending = false;
#endif
#if defined(PANIO_USE_SD) && PANIO_USE_SD
  sd_op.pending = false;
#endif
#if defined(PANIO_USE_PULSE) && PANIO_USE_PULSE
  pulse_op.pending = false;
#endif
#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
  central_op.pending = false;
#endif
#if defined(PANIO_USE_AUDIO) && PANIO_USE_AUDIO
  memset(audio_ops, 0, sizeof audio_ops);
#endif
  memset(irqs, 0, sizeof irqs);
  memset(watched, 0, sizeof watched);
  before_sleep.pending = false;
  alarm_armed = false;
  irq_depth = 0;
}

void mock_reset(uint32_t now_ms) {
  memset(&mock, 0, sizeof mock);
  reset_interrupts();
  mock.now_ms = now_ms;
#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
  memset(udp_slots, 0, sizeof udp_slots);
#endif
#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
  memset(tcp_ops, 0, sizeof tcp_ops);
  tcp_slots = 0;
  tcp_port = 0;
#endif
#if PANIO_CORES > 1
  reset_thread = pthread_self();
#endif
#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
  reset_wifi();
#endif
#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
  start_adv_out_err = NULL;
  panio_ble_rx_reset(NULL, 0);
#endif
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
                                        .arg1 = (uint16_t)panio_hal_now_us()});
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

static bool can_jump_to_reset(void) {
#if PANIO_CORES > 1
  if (!pthread_equal(pthread_self(), reset_thread)) return false;
#endif
  return mock.reset_jmp != NULL;
}

static _Noreturn void reboot(panio_wake_reason_t reason) {
  reset_interrupts();
  mock.wake_reason = reason;
  mock.reset = true;
  if (can_jump_to_reset()) longjmp(*mock.reset_jmp, 1);
  fwrite(mock.log.bytes, 1, mock.log.len, stderr);
  fflush(stderr);
  _Exit(2);
}

_Noreturn void panio_hal_reset(void) { reboot(PANIO_WAKE_RESET); }

panio_wake_reason_t panio_hal_wake_reason(void) { return mock.wake_reason; }

_Noreturn void panio_hal_deep_sleep(const panio_sleep_cfg_t *cfg) {
  mock.sleep = *cfg;
  uint8_t pin = cfg->wake_pin;
  bool high = cfg->wake_level == PANIO_WAKE_LEVEL_HIGH;
  uint32_t delay = cfg->timer_ms;
  panio_wake_reason_t reason = delay ? PANIO_WAKE_TIMER : PANIO_WAKE_RESET;
  if (pin != PANIO_PIN_NONE) {
    require(pin < MOCK_PINS, "invalid wake pin");
    if (mock.levels[pin] == high) reboot(PANIO_WAKE_PIN);
    for (uint8_t i = 0; i < MOCK_IRQ_QUEUE; i++) {
      mock_irq_t *irq = &irqs[i];
      if (!irq->pending || irq->event.type != PANIO_EVENT_GPIO_EDGE || irq->event.id != pin ||
          irq->event.arg0 != high) continue;
      uint32_t wait = irq->at_ms - mock.now_ms;
      if (reason != PANIO_WAKE_RESET && wait > delay) continue;
      delay = wait;
      reason = PANIO_WAKE_PIN;
    }
    if (reason == PANIO_WAKE_PIN) mock.levels[pin] = high;
  }
  mock.now_ms += delay;
  reboot(reason);
}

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

/* As on the RP2, where the interrupt of an alarm only wakes a core that already sleeps. */
void mock_lose_next_alarm(void) { loses_alarm = true; }

uint32_t panio_hal_irq_save(void) {
  if (irq_depth == 0 && before_sleep.pending) raise_irq(&before_sleep);
  if (irq_depth == 0 && loses_alarm && alarm_armed) {
    mock.now_ms = alarm_ms;
    alarm_armed = loses_alarm = false;
  }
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

/* ---- Wi-Fi ---- */

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
static void copy_text(char into[MOCK_TEXT], const char *text) {
  size_t len = text == NULL ? 0 : strlen(text);
  require(len < MOCK_TEXT, "text longer than MOCK_TEXT");
  if (len > 0) memcpy(into, text, len);
  into[len] = '\0';
}

void mock_wifi_link(bool connected) {
  if (mock.wifi.connected == connected) return;
  mock.wifi.connected = connected;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_WIFI, .arg0 = connected});
}

static void finish_connect(void) {
  wifi_op.pending = false;
  *wifi_op.out_err = mock.wifi.connect_result;
  if (mock.wifi.connect_result == PANIO_WIFI_OK) mock_wifi_link(true);
}

static void finish_http(void) {
  panio_wifi_err_t err = mock.wifi.connected ? mock.wifi.http_result : PANIO_WIFI_DISCONNECTED;
  bool answered = err == PANIO_WIFI_OK;
  size_t room = wifi_op.rx_cap - 1u;
  size_t len = answered ? strlen(mock.wifi.http_body) : 0;
  if (len > room) {
    len = room;
    err = PANIO_WIFI_BUFFER_OVERFLOW;
  }
  wifi_op.pending = false;
  memcpy(wifi_op.rx_buf, mock.wifi.http_body, len);
  wifi_op.rx_buf[len] = '\0';
  *wifi_op.out_len = (uint16_t)len;
  *wifi_op.out_status = answered ? mock.wifi.http_status : 0;
  *wifi_op.out_err = err;
}

static void start_wifi_op(uint8_t task_id, void (*finish)(void)) {
  wifi_op.pending = true;
  schedule((mock_irq_t){.at_ms = mock.now_ms + 1,
                        .event = {.type = PANIO_EVENT_TASK_WAKE, .id = task_id},
                        .finish = finish});
}

panio_err_t panio_hal_wifi_connect_async(const char *ssid, const char *password, uint8_t task_id,
                                         panio_wifi_err_t *out_err) {
  if (wifi_op.pending) return PANIO_ERR_BUSY;
  copy_text(mock.wifi.ssid, ssid);
  copy_text(mock.wifi.password, password);
  wifi_op.out_err = out_err;
  start_wifi_op(task_id, finish_connect);
  return PANIO_OK;
}

void panio_hal_wifi_disconnect(void) { mock_wifi_link(false); }
void panio_hal_wifi_set_power_save(bool enabled) { mock.wifi.power_save = enabled; }
bool panio_hal_wifi_is_connected(void) { return mock.wifi.connected; }
int8_t panio_hal_wifi_rssi(void) { return mock.wifi.connected ? mock.wifi.rssi : 0; }
const char *panio_hal_wifi_ip(void) { return mock.wifi.connected ? "192.168.4.2" : "0.0.0.0"; }

panio_err_t panio_hal_wifi_http_async(panio_http_method_t method, const char *url, const char *body,
                                      const char *content_type, char *rx_buf, uint16_t rx_cap,
                                      uint16_t *out_status, uint16_t *out_len, uint8_t task_id,
                                      panio_wifi_err_t *out_err) {
  if (rx_cap == 0) return PANIO_ERR_INVALID;
  if (wifi_op.pending) return PANIO_ERR_BUSY;
  mock.wifi.method = method;
  copy_text(mock.wifi.url, url);
  copy_text(mock.wifi.body, body);
  copy_text(mock.wifi.content_type, content_type);
  wifi_op.rx_buf = rx_buf;
  wifi_op.rx_cap = rx_cap;
  wifi_op.out_status = out_status;
  wifi_op.out_len = out_len;
  wifi_op.out_err = out_err;
  start_wifi_op(task_id, finish_http);
  return PANIO_OK;
}

static void finish_ap(void) {
  wifi_op.pending = false;
  *wifi_op.out_err = mock.wifi.ap_result;
  mock.wifi.ap_active = mock.wifi.ap_result == PANIO_WIFI_OK;
}

panio_err_t panio_hal_wifi_start_ap_async(const char *ssid, const char *password, uint8_t channel,
                                          uint8_t task_id, panio_wifi_err_t *out_err) {
  if (!ssid || !*ssid || strlen(ssid) > 32 || !password || channel > 13) return PANIO_ERR_INVALID;
  size_t len = strlen(password);
  if ((len && len < 8) || len > 63) return PANIO_ERR_INVALID;
  if (wifi_op.pending) return PANIO_ERR_BUSY;
  copy_text(mock.wifi.ap_ssid, ssid);
  copy_text(mock.wifi.ap_password, password);
  mock.wifi.ap_channel = channel ? channel : 1;
  wifi_op.out_err = out_err;
  start_wifi_op(task_id, finish_ap);
  return PANIO_OK;
}

void panio_hal_wifi_stop_ap(void) { mock.wifi.ap_active = false; }
bool panio_hal_wifi_is_ap_active(void) { return mock.wifi.ap_active; }
const char *panio_hal_wifi_ap_ip(void) { return mock.wifi.ap_active ? "192.168.4.1" : "0.0.0.0"; }
#endif

#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
static bool valid_udp_slot(uint8_t slot) {
#if PANIO_CORES > 1
  if (panio_hal_core_id() != 0) return false;
#endif
  return slot < PANIO_UDP_MAX_SLOTS;
}

uint16_t panio_hal_udp_port(uint8_t slot) {
  return valid_udp_slot(slot) ? mock.udp[slot].port : 0;
}

bool panio_hal_udp_is_open(uint8_t slot) { return panio_hal_udp_port(slot) != 0; }

static bool udp_port_taken(uint16_t port) {
  for (uint8_t i = 0; i < PANIO_UDP_MAX_SLOTS; i++)
    if (mock.udp[i].port == port) return true;
  return false;
}

panio_err_t panio_hal_udp_bind(uint8_t slot, uint16_t port, uint8_t *rx_storage,
                               uint16_t max_packet, uint8_t queue_depth, uint16_t *out_port) {
  if (!valid_udp_slot(slot) || !rx_storage || !out_port) return PANIO_ERR_INVALID;
  if (!max_packet || max_packet > PANIO_UDP_MAX_PACKET) return PANIO_ERR_INVALID;
  if (!queue_depth || queue_depth > PANIO_UDP_MAX_QUEUE) return PANIO_ERR_INVALID;
  if (panio_hal_udp_is_open(slot)) return PANIO_ERR_BUSY;
  if (port == 0) {
    port = 49152;
    while (udp_port_taken(port)) port++;
  }
  udp_slots[slot] = (udp_slot_t){.storage = rx_storage, .max_packet = max_packet,
                                 .depth = queue_depth};
  mock.udp[slot] = (mock_udp_t){.port = port};
  *out_port = port;
  return PANIO_OK;
}

void panio_hal_udp_close(uint8_t slot) {
  if (!panio_hal_udp_is_open(slot)) return;
  udp_reader_t *reader = &udp_slots[slot].reader;
  if (reader->err) finish_udp(reader, PANIO_UDP_CLOSED);
  mock.udp[slot].port = 0;
}

static void deliver_udp(udp_slot_t *slot) {
  udp_reader_t *reader = &slot->reader;
  const udp_packet_t *packet = &slot->packets[slot->tail];
  uint16_t cap = reader->cap < slot->max_packet ? reader->cap : slot->max_packet;
  uint16_t len = packet->len < cap ? packet->len : cap;
  if (len > 0) memcpy(reader->buf, slot->storage + slot->tail * slot->max_packet, len);
  memcpy(reader->ip, packet->ip, sizeof packet->ip);
  *reader->len = len;
  *reader->port = packet->port;
  slot->tail = (slot->tail + 1) % slot->depth;
  slot->count--;
  finish_udp(reader, len < packet->len ? PANIO_UDP_BUFFER_OVERFLOW : PANIO_UDP_OK);
}

void mock_udp_feed(uint8_t slot, const char *ip, uint16_t port, const void *bytes, uint16_t len) {
  require(panio_hal_udp_is_open(slot) && strlen(ip) < 16, "UDP feed");
  udp_slot_t *target = &udp_slots[slot];
  if (target->count == target->depth) return;
  uint8_t head = (target->tail + target->count) % target->depth;
  udp_packet_t *packet = &target->packets[head];
  memcpy(packet->ip, ip, strlen(ip) + 1);
  packet->port = port;
  packet->len = len;
  uint16_t size = target->max_packet;
  if (len) memcpy(target->storage + head * size, bytes, len < size ? len : size);
  target->count++;
  if (target->reader.err) deliver_udp(target);
}

panio_err_t panio_hal_udp_recv_async(uint8_t slot, uint8_t *buf, uint16_t cap,
                                     uint32_t timeout_ms, uint16_t *out_len,
                                     char out_ip[16], uint16_t *out_port,
                                     uint8_t task_id, panio_udp_err_t *out_err) {
  if (!valid_udp_slot(slot) || (cap > 0 && !buf) || !out_len || !out_ip || !out_port || !out_err)
    return PANIO_ERR_INVALID;
  udp_slot_t *target = &udp_slots[slot];
  if (target->reader.err) return PANIO_ERR_BUSY;
  *out_len = 0;
  *out_port = 0;
  out_ip[0] = '\0';
  target->reader = (udp_reader_t){.task_id = task_id, .buf = buf, .cap = cap, .len = out_len,
                                  .ip = out_ip, .port = out_port, .err = out_err,
                                  .timed = timeout_ms != PANIO_UDP_NO_TIMEOUT,
                                  .due = mock.now_ms + timeout_ms};
  if (!panio_hal_udp_is_open(slot)) finish_udp(&target->reader, PANIO_UDP_CLOSED);
  else if (target->count) deliver_udp(target);
  else if (timeout_ms == 0) finish_udp(&target->reader, PANIO_UDP_TIMEOUT);
  return PANIO_OK;
}

static panio_udp_err_t send_udp(uint8_t slot, const char *ip, uint16_t port,
                                const uint8_t *data, uint16_t len) {
  struct in_addr address;
  if (!panio_hal_udp_is_open(slot)) return PANIO_UDP_CLOSED;
  if (!port || strlen(ip) >= 16 || inet_pton(AF_INET, ip, &address) != 1)
    return PANIO_UDP_INVALID_ADDR;
  if (len > udp_slots[slot].max_packet) return PANIO_UDP_BUFFER_OVERFLOW;
  mock_udp_t *udp = &mock.udp[slot];
  memcpy(udp->tx_ip, ip, strlen(ip) + 1);
  udp->tx_port = port;
  udp->tx.len = 0;
  if (len > 0) capture(&udp->tx, data, len);
  if (strcmp(ip, "127.0.0.1") == 0) {
    for (uint8_t i = 0; i < PANIO_UDP_MAX_SLOTS; i++)
      if (mock.udp[i].port == port) mock_udp_feed(i, ip, udp->port, data, len);
  }
  return PANIO_UDP_OK;
}

panio_err_t panio_hal_udp_send_async(uint8_t slot, const char *ip, uint16_t port,
                                     const uint8_t *data, uint16_t len, uint8_t task_id,
                                     panio_udp_err_t *out_err) {
  if (!valid_udp_slot(slot) || !ip || (len > 0 && !data) || !out_err) return PANIO_ERR_INVALID;
  udp_wake(task_id, out_err, send_udp(slot, ip, port, data, len));
  return PANIO_OK;
}
#endif

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
panio_err_t panio_hal_tcp_listen(uint16_t port, uint8_t max_conns) {
  if (!max_conns || max_conns > PANIO_TCP_MAX_SLOTS) return PANIO_ERR_INVALID;
  if (tcp_slots) return PANIO_ERR_BUSY;
  tcp_port = port ? port : 49152;
  tcp_slots = max_conns;
  return PANIO_OK;
}

uint16_t panio_hal_tcp_port(void) { return tcp_port; }

bool panio_hal_tcp_is_open(uint8_t slot) { return slot < tcp_slots && mock.tcp[slot].open; }

void panio_hal_tcp_close(uint8_t slot) {
  if (slot >= tcp_slots) return;
  mock.tcp[slot].open = false;
  mock.tcp[slot].waiting = false;
  finish_tcp(slot, PANIO_TCP_CLOSED);
}

void panio_hal_tcp_stop(void) {
  for (uint8_t i = 0; i < tcp_slots; i++) panio_hal_tcp_close(i);
  tcp_port = 0;
  tcp_slots = 0;
}

static void tcp_ready(tcp_op_t *op) {
  op->timed = true;
  op->due = mock.now_ms + 1;
}

void mock_tcp_connect(uint8_t slot) {
  require(slot < tcp_slots && !mock.tcp[slot].open && !mock.tcp[slot].waiting, "TCP connect");
  mock.tcp[slot] = (mock_tcp_t){.waiting = true};
  if (tcp_ops[slot].action == TCP_ACCEPT) tcp_ready(&tcp_ops[slot]);
}

void mock_tcp_feed(uint8_t slot, const void *bytes, uint16_t len) {
  require(panio_hal_tcp_is_open(slot) || (slot < tcp_slots && mock.tcp[slot].waiting), "TCP feed");
  if (!len) return;
  capture(&mock.tcp[slot].rx, bytes, len);
  if (tcp_ops[slot].action == TCP_RECV) tcp_ready(&tcp_ops[slot]);
}

static panio_err_t start_tcp(uint8_t slot, tcp_op_t op) {
  if (slot >= tcp_slots || !op.err) return PANIO_ERR_INVALID;
  if (tcp_ops[slot].action != TCP_IDLE) return PANIO_ERR_BUSY;
  mock_tcp_t *tcp = &mock.tcp[slot];
  if (op.action == TCP_ACCEPT) {
    if (tcp->open) return PANIO_ERR_BUSY;
    if (tcp->waiting) tcp_ready(&op);
  } else {
    if (!tcp->open) return PANIO_ERR_INVALID;
    if (op.action == TCP_SEND || tcp->rx.len) tcp_ready(&op);
  }
  tcp_ops[slot] = op;
  return PANIO_OK;
}

panio_err_t panio_hal_tcp_accept_async(uint8_t slot, uint8_t task_id, panio_tcp_err_t *out_err) {
  return start_tcp(slot, (tcp_op_t){.action = TCP_ACCEPT, .task_id = task_id, .err = out_err});
}

panio_err_t panio_hal_tcp_recv_async(uint8_t slot, uint8_t *buf, uint16_t cap, uint32_t timeout_ms,
                                     uint16_t *out_len, uint8_t task_id, panio_tcp_err_t *out_err) {
  if (!buf || !cap || !out_len) return PANIO_ERR_INVALID;
  return start_tcp(slot, (tcp_op_t){.action = TCP_RECV, .task_id = task_id, .err = out_err,
                                    .rx = buf, .size = cap, .out_len = out_len,
                                    .timed = timeout_ms != PANIO_TCP_NO_TIMEOUT,
                                    .due = mock.now_ms + timeout_ms});
}

panio_err_t panio_hal_tcp_send_async(uint8_t slot, const uint8_t *data, uint16_t len, uint8_t flags,
                                     uint8_t task_id, panio_tcp_err_t *out_err) {
  if (!data && len) return PANIO_ERR_INVALID;
  panio_err_t err = start_tcp(slot, (tcp_op_t){.action = TCP_SEND, .task_id = task_id,
                                               .err = out_err, .tx = data, .size = len});
  if (err == PANIO_OK) mock.tcp[slot].flags = flags;
  return err;
}
#endif

/* ---- BLE ---- */

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
void mock_ble_link(bool connected) {
  if (mock.ble.connected == connected) return;
  mock.ble.connected = connected;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_BLE, .arg0 = connected});
}

static uint16_t store_ble_value(uint8_t char_id, const void *data, uint16_t len) {
  require(char_id < mock.ble.char_count, "unknown BLE characteristic");
  uint16_t max_len = mock.ble.defs[char_id].max_len;
  mock_ble_char_t *stored = &mock.ble.chars[char_id];
  stored->len = len < max_len ? len : max_len;
  if (stored->len > 0) memcpy(stored->bytes, data, stored->len);
  return stored->len;
}

void mock_ble_write(uint8_t char_id, const void *data, uint16_t len) {
  require(mock.ble.connected, "BLE write without a central");
  uint32_t irq = panio_hal_irq_save();
  require(store_ble_value(char_id, data, len) == len, "BLE write longer than max_len");
  require((mock.ble.defs[char_id].props & PANIO_BLE_PROP_WRITE) != 0, "BLE write not allowed");
  panio_ble_rx_push(char_id, data, len);
  panio_hal_irq_restore(irq);
}

void panio_hal_ble_configure(const char *name, const panio_ble_char_def_t *chars,
                             uint8_t char_count) {
  require(char_count <= MOCK_BLE_CHARS, "more than MOCK_BLE_CHARS characteristics");
  require(ble_values_fit(chars, char_count), "invalid BLE value capacity");
  mock.ble.name = name;
  mock.ble.defs = chars;
  mock.ble.char_count = char_count;
  panio_ble_rx_reset(chars, char_count);
  memset(mock.ble.chars, 0, sizeof mock.ble.chars);
}

static void finish_start_adv(void) {
  *start_adv_out_err = mock.ble.start_result;
  start_adv_out_err = NULL;
  mock.ble.advertising = mock.ble.start_result == PANIO_BLE_OK;
}

panio_err_t panio_hal_ble_start_adv_async(uint8_t task_id, panio_ble_err_t *out_err) {
  if (start_adv_out_err != NULL) return PANIO_ERR_BUSY;
  start_adv_out_err = out_err;
  schedule((mock_irq_t){.at_ms = mock.now_ms + 1,
                        .event = {.type = PANIO_EVENT_TASK_WAKE, .id = task_id},
                        .finish = finish_start_adv});
  return PANIO_OK;
}

void panio_hal_ble_stop_adv(void) { mock.ble.advertising = false; }
bool panio_hal_ble_is_connected(void) { return mock.ble.connected; }

void panio_hal_ble_char_write(uint8_t char_id, const uint8_t *data, uint16_t len, bool notify) {
  uint32_t irq = panio_hal_irq_save();
  store_ble_value(char_id, data, len);
  if (notify && mock.ble.connected) mock.ble.chars[char_id].notified++;
  panio_hal_irq_restore(irq);
}

uint16_t panio_hal_ble_char_read(uint8_t char_id, uint8_t *out, uint16_t cap) {
  require(char_id < mock.ble.char_count, "unknown BLE characteristic");
  uint32_t irq = panio_hal_irq_save();
  const mock_ble_char_t *stored = &mock.ble.chars[char_id];
  uint16_t len = stored->len < cap ? stored->len : cap;
  if (len > 0) memcpy(out, stored->bytes, len);
  panio_hal_irq_restore(irq);
  return len;
}
#endif

/* ---- Stepper motors ---- */

#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER
panio_err_t panio_hal_stepper_configure(uint8_t slot, uint8_t step_pin, uint8_t dir_pin,
                                        uint8_t enable_pin, bool invert_dir, bool invert_enable) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS || step_pin == dir_pin) return PANIO_ERR_INVALID;
  mock.steppers[slot] = (mock_stepper_t){.step = step_pin,
                                         .dir = dir_pin,
                                         .enable = enable_pin,
                                         .invert_dir = invert_dir,
                                         .invert_enable = invert_enable,
                                         .configured = true};
  return PANIO_OK;
}

void panio_hal_stepper_set_enabled(uint8_t slot, bool enabled) {
  mock.steppers[slot].enabled = enabled;
}

int32_t panio_hal_stepper_position(uint8_t slot) { return mock.steppers[slot].position; }

void panio_hal_stepper_set_position(uint8_t slot, int32_t pos) {
  if (!mock.steppers[slot].moving) mock.steppers[slot].position = pos;
}

panio_err_t panio_hal_stepper_move_async(uint8_t slot, int32_t delta_steps, uint32_t max_speed_sps,
                                         uint32_t accel_sps2, uint8_t task_id,
                                         panio_err_t *out_err) {
  mock_stepper_t *stepper = &mock.steppers[slot];
  if (!stepper->configured || max_speed_sps == 0) return PANIO_ERR_INVALID;
  if (stepper->moving) return PANIO_ERR_BUSY;
  stepper->moving = true;
  stepper->delta = delta_steps;
  stepper->max_speed = max_speed_sps;
  stepper->acceleration = accel_sps2;
  uint64_t steps = (uint64_t)(delta_steps < 0 ? -(int64_t)delta_steps : delta_steps);
  uint32_t duration = (uint32_t)((steps * 1000u + max_speed_sps - 1u) / max_speed_sps);
  stepper_ops[slot] = (stepper_op_t){.start_ms = mock.now_ms,
                                     .due = mock.now_ms + (duration > 0 ? duration : 1),
                                     .task_id = task_id,
                                     .out_err = out_err};
  return PANIO_OK;
}

void panio_hal_stepper_stop(uint8_t slot, bool smooth) {
  (void)smooth;
  mock_stepper_t *stepper = &mock.steppers[slot];
  if (!stepper->moving) return;
  uint32_t elapsed = mock.now_ms - stepper_ops[slot].start_ms;
  int32_t steps = (int32_t)((uint64_t)elapsed * stepper->max_speed / 1000u);
  finish_stepper(slot, stepper->delta < 0 ? -steps : steps);
}
#endif

/* ---- PSRAM ---- */

#if defined(PANIO_USE_PSRAM) && PANIO_USE_PSRAM
void *panio_hal_psram_alloc(size_t bytes) { return malloc(bytes); }
void panio_hal_psram_free(void *ptr) { free(ptr); }
size_t panio_hal_psram_free_bytes(void) { return 8u * 1024 * 1024; }
#endif

/* ---- Camera ---- */

#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
panio_err_t panio_hal_camera_init(const panio_cam_cfg_t *cfg) {
  if (mock.camera.open) return PANIO_ERR_BUSY;
  mock.camera.cfg = *cfg;
  mock.camera.open = mock.camera.init_result == PANIO_OK;
  return mock.camera.init_result;
}

void panio_hal_camera_deinit(void) { mock.camera.open = false; }

static void finish_capture(void) {
  camera_op.pending = false;
  panio_err_t err = mock.camera.capture_result;
  if (err == PANIO_OK && mock.camera.frame_len > camera_op.cap) err = PANIO_ERR_OVERRUN;
  if (err == PANIO_OK) {
    memcpy(camera_op.dst, mock.camera.frame, mock.camera.frame_len);
    *camera_op.out_len = mock.camera.frame_len;
    *camera_op.out_w = mock.camera.cfg.width;
    *camera_op.out_h = mock.camera.cfg.height;
  }
  *camera_op.out_err = err;
}

panio_err_t panio_hal_camera_capture_async(uint8_t *dst, size_t cap, size_t *out_len,
                                           uint16_t *out_w, uint16_t *out_h, uint8_t task_id,
                                           panio_err_t *out_err) {
  if (!mock.camera.open) return PANIO_ERR_INVALID;
  if (camera_op.pending) return PANIO_ERR_BUSY;
  camera_op.pending = true;
  camera_op.dst = dst;
  camera_op.cap = cap;
  camera_op.out_len = out_len;
  camera_op.out_w = out_w;
  camera_op.out_h = out_h;
  camera_op.out_err = out_err;
  schedule((mock_irq_t){.at_ms = mock.now_ms + 1,
                        .event = {.type = PANIO_EVENT_TASK_WAKE, .id = task_id},
                        .finish = finish_capture});
  return PANIO_OK;
}

panio_err_t panio_hal_camera_set_control(uint8_t control_id, int32_t value) {
  if (!mock.camera.open || control_id >= 6) return PANIO_ERR_INVALID;
  mock.camera.controls[control_id] = value;
  return PANIO_OK;
}
#endif

/* ---- SD cards ---- */

#if defined(PANIO_USE_SD) && PANIO_USE_SD
mock_sd_file_t *mock_sd_find(const char *path) {
  for (uint8_t i = 0; i < MOCK_SD_FILES; i++) {
    if (*path != '\0' && strcmp(mock.sd.files[i].path, path) == 0) return &mock.sd.files[i];
  }
  return NULL;
}

static mock_sd_file_t *create_sd_file(const char *path) {
  for (uint8_t i = 0; i < MOCK_SD_FILES; i++) {
    mock_sd_file_t *file = &mock.sd.files[i];
    if (*file->path != '\0') continue;
    *file = (mock_sd_file_t){0};
    strcpy(file->path, path);
    return file;
  }
  return NULL;
}

/* The buffers are only used here, so that the sanitizer finds one that is gone by then. */
static void finish_sd(void) {
  sd_op.pending = false;
  mock.sd.operations += 1;
  sd_op.file = mock_sd_find(sd_op.path);
  *sd_op.out_err = mock.sd.result == PANIO_SD_OK_ERR ? sd_op.run() : mock.sd.result;
}

static panio_err_t start_sd(const char *path, uint8_t task_id, panio_sd_fs_err_t *out_err,
                            panio_sd_fs_err_t (*run)(void)) {
  if (sd_op.pending) return PANIO_ERR_BUSY;
  if (path != NULL && (*path != '/' || strlen(path) >= sizeof sd_op.path)) return PANIO_ERR_INVALID;
  sd_op.pending = true;
  sd_op.run = run;
  sd_op.out_err = out_err;
  strcpy(sd_op.path, path != NULL ? path : "");
  schedule((mock_irq_t){.at_ms = mock.now_ms + 1,
                        .event = {.type = PANIO_EVENT_TASK_WAKE, .id = task_id},
                        .finish = finish_sd});
  return PANIO_OK;
}

static panio_sd_fs_err_t run_mount(void) {
  mock.sd.mounted = true;
  return PANIO_SD_OK_ERR;
}

panio_err_t panio_hal_sd_mount_async(const panio_sd_cfg_t *cfg, uint8_t task_id,
                                     panio_sd_fs_err_t *out_err) {
  mock.sd.cfg = *cfg;
  return start_sd(NULL, task_id, out_err, run_mount);
}

void panio_hal_sd_unmount(void) { mock.sd.mounted = false; }
bool panio_hal_sd_is_mounted(void) { return mock.sd.mounted; }

static panio_sd_fs_err_t run_read(void) {
  if (!mock.sd.mounted) return PANIO_SD_NOT_MOUNTED;
  if (sd_op.file == NULL) return PANIO_SD_NOT_FOUND;
  const mock_capture_t *data = &sd_op.file->data;
  size_t left = sd_op.offset < data->len ? data->len - sd_op.offset : 0;
  *sd_op.out_len = left < sd_op.len ? left : sd_op.len;
  if (*sd_op.out_len > 0) memcpy(sd_op.buf, &data->bytes[sd_op.offset], *sd_op.out_len);
  return PANIO_SD_OK_ERR;
}

panio_err_t panio_hal_sd_read_async(const char *path, uint32_t offset, uint8_t *buf, size_t cap,
                                    size_t *out_len, uint8_t task_id, panio_sd_fs_err_t *out_err) {
  panio_err_t err = start_sd(path, task_id, out_err, run_read);
  if (err != PANIO_OK) return err;
  sd_op.offset = offset;
  sd_op.buf = buf;
  sd_op.len = cap;
  sd_op.out_len = out_len;
  return PANIO_OK;
}

static panio_sd_fs_err_t run_write(void) {
  if (!mock.sd.mounted) return PANIO_SD_NOT_MOUNTED;
  mock_sd_file_t *file = sd_op.file != NULL ? sd_op.file : create_sd_file(sd_op.path);
  if (file == NULL) return PANIO_SD_NO_SPACE;
  if (file->is_dir) return PANIO_SD_INVALID;
  if (!sd_op.append) file->data.len = 0;
  if (sd_op.len > 0) capture(&file->data, sd_op.data, sd_op.len);
  return PANIO_SD_OK_ERR;
}

panio_err_t panio_hal_sd_write_async(const char *path, const uint8_t *data, size_t len, bool append,
                                     uint8_t task_id, panio_sd_fs_err_t *out_err) {
  panio_err_t err = start_sd(path, task_id, out_err, run_write);
  if (err != PANIO_OK) return err;
  sd_op.data = data;
  sd_op.len = len;
  sd_op.append = append;
  return PANIO_OK;
}

static panio_sd_fs_err_t run_remove(void) {
  if (!mock.sd.mounted) return PANIO_SD_NOT_MOUNTED;
  if (sd_op.file == NULL) return PANIO_SD_NOT_FOUND;
  *sd_op.file = (mock_sd_file_t){0};
  return PANIO_SD_OK_ERR;
}

panio_err_t panio_hal_sd_remove_async(const char *path, uint8_t task_id,
                                      panio_sd_fs_err_t *out_err) {
  return start_sd(path, task_id, out_err, run_remove);
}

static panio_sd_fs_err_t run_stat(void) {
  if (!mock.sd.mounted) return PANIO_SD_NOT_MOUNTED;
  if (sd_op.file == NULL) return PANIO_SD_NOT_FOUND;
  *sd_op.out_size = sd_op.file->data.len;
  *sd_op.out_is_dir = sd_op.file->is_dir;
  return PANIO_SD_OK_ERR;
}

panio_err_t panio_hal_sd_stat_async(const char *path, uint32_t *out_size, bool *out_is_dir,
                                    uint8_t task_id, panio_sd_fs_err_t *out_err) {
  panio_err_t err = start_sd(path, task_id, out_err, run_stat);
  if (err != PANIO_OK) return err;
  sd_op.out_size = out_size;
  sd_op.out_is_dir = out_is_dir;
  return PANIO_OK;
}

static panio_sd_fs_err_t run_mkdir(void) {
  if (!mock.sd.mounted) return PANIO_SD_NOT_MOUNTED;
  if (sd_op.file != NULL) return PANIO_SD_EXISTS;
  mock_sd_file_t *folder = create_sd_file(sd_op.path);
  if (folder == NULL) return PANIO_SD_NO_SPACE;
  folder->is_dir = true;
  return PANIO_SD_OK_ERR;
}

panio_err_t panio_hal_sd_mkdir_async(const char *path, uint8_t task_id,
                                     panio_sd_fs_err_t *out_err) {
  return start_sd(path, task_id, out_err, run_mkdir);
}
#endif

/* ---- Dual-core: core 1 is a real host thread ---- */

#if PANIO_CORES > 1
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

/* ---- Pulses ---- */

#if defined(PANIO_USE_PULSE) && PANIO_USE_PULSE
/* The pulses are read again and the answer is written here, so that ASan finds freed arrays. */
static void finish_pulse(void) {
  mock_pulse_t *line = &mock.pulse;
  uint16_t answer[MOCK_PULSES];
  if (pulse_op.tx) memcpy(line->tx, pulse_op.tx, line->tx_count * sizeof *line->tx);
  uint16_t count = line->answer ? line->answer(answer) : 0;
  *pulse_op.out_err = PANIO_OK;
  if (pulse_op.rx) {
    if (count == 0) *pulse_op.out_err = PANIO_ERR_TIMEOUT;
    if (count > pulse_op.cap) *pulse_op.out_err = PANIO_ERR_OVERRUN;
    if (count > pulse_op.cap) count = pulse_op.cap;
    if (count) memcpy(pulse_op.rx, answer, count * sizeof *answer);
    *pulse_op.out_count = count;
  }
  pulse_op.pending = false;
}

static panio_err_t start_pulse(uint8_t task_id) {
  mock_pulse_t *line = &mock.pulse;
  if (pulse_op.pending) return PANIO_ERR_BUSY;
  bool listens = pulse_op.rx != NULL;
  if (!line->tick_hz || (listens && (!pulse_op.cap || !line->timeout_ms || !line->idle_ticks ||
                                     line->idle_ticks > 0x7FFF))) {
    return PANIO_ERR_INVALID;
  }
  if (!pulse_op.tx && !listens) return PANIO_ERR_INVALID;
  if (pulse_op.tx && !line->tx_count) return PANIO_ERR_INVALID;
  require(line->tx_count <= MOCK_PULSES, "more than MOCK_PULSES pulses");
  for (uint16_t i = 0; i < line->tx_count; i++) {
    if ((pulse_op.tx[i] & 0x7FFF) == 0) return PANIO_ERR_INVALID;
  }
  pulse_op.pending = true;
  uint32_t delay = listens && !line->answer ? line->timeout_ms : 1;
  schedule((mock_irq_t){.at_ms = mock.now_ms + delay,
                        .event = {.type = PANIO_EVENT_TASK_WAKE, .id = task_id},
                        .finish = finish_pulse});
  return PANIO_OK;
}

panio_err_t panio_hal_pulse_tx_async(uint8_t pin, uint32_t tick_hz, uint32_t carrier_hz,
                                     bool idle_level, const uint16_t *pulses, uint16_t count,
                                     uint8_t task_id, panio_err_t *out_err) {
  if (pulse_op.pending) return PANIO_ERR_BUSY;
  uint16_t (*answer)(uint16_t *) = mock.pulse.answer;
  mock.pulse = (mock_pulse_t){.pin = pin, .tick_hz = tick_hz, .carrier_hz = carrier_hz,
                              .idle_level = idle_level, .tx_count = count, .answer = answer};
  pulse_op.tx = pulses;
  pulse_op.rx = NULL;
  pulse_op.out_err = out_err;
  return start_pulse(task_id);
}

panio_err_t panio_hal_pulse_rx_async(uint8_t pin, uint32_t tick_hz, bool idle_level,
                                     uint16_t idle_ticks, uint32_t timeout_ms, uint16_t *out_pulses,
                                     uint16_t cap, uint16_t *out_count, uint8_t task_id,
                                     panio_err_t *out_err) {
  return panio_hal_pulse_tx_rx_async(pin, tick_hz, idle_level, NULL, 0, idle_ticks, timeout_ms,
                                     out_pulses, cap, out_count, task_id, out_err);
}

panio_err_t panio_hal_pulse_tx_rx_async(uint8_t pin, uint32_t tick_hz, bool idle_level,
                                        const uint16_t *tx_pulses, uint16_t tx_count,
                                        uint16_t rx_idle_ticks, uint32_t rx_timeout_ms,
                                        uint16_t *rx_pulses, uint16_t rx_cap, uint16_t *out_rx_count,
                                        uint8_t task_id, panio_err_t *out_err) {
  if (pulse_op.pending) return PANIO_ERR_BUSY;
  uint16_t (*answer)(uint16_t *) = mock.pulse.answer;
  mock.pulse = (mock_pulse_t){.pin = pin, .tick_hz = tick_hz, .timeout_ms = rx_timeout_ms,
                              .idle_level = idle_level, .idle_ticks = rx_idle_ticks,
                              .tx_count = tx_count, .answer = answer};
  pulse_op.tx = tx_pulses;
  pulse_op.rx = rx_pulses;
  pulse_op.cap = rx_cap;
  pulse_op.out_count = out_rx_count;
  pulse_op.out_err = out_err;
  return start_pulse(task_id);
}
#endif

/* ---- BLE central ---- */

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
static void finish_central(void) {
  *central_op.out_err = central_op.run();
  central_op.pending = false;
}

static panio_err_t start_central(uint32_t delay_ms, uint8_t task_id) {
  central_op.pending = true;
  schedule((mock_irq_t){.at_ms = mock.now_ms + delay_ms + 1,
                        .event = {.type = PANIO_EVENT_TASK_WAKE, .id = task_id},
                        .finish = finish_central});
  return PANIO_OK;
}

static panio_ble_err_t finish_scan(void) {
  uint8_t count = mock.central.found_count < central_op.len ? mock.central.found_count
                                                            : (uint8_t)central_op.len;
  if (count) memcpy(central_op.found, mock.central.found, count * sizeof *central_op.found);
  *central_op.out_count = count;
  return PANIO_BLE_OK;
}

panio_err_t panio_hal_ble_scan_async(uint32_t duration_ms, panio_ble_scan_result_t *out_results,
                                     uint8_t cap, uint8_t *out_count, uint8_t task_id,
                                     panio_ble_err_t *out_err) {
  if (central_op.pending) return PANIO_ERR_BUSY;
  central_op.run = finish_scan;
  central_op.found = out_results;
  central_op.len = cap;
  central_op.out_count = out_count;
  central_op.out_err = out_err;
  mock.central.timeout_ms = duration_ms;
  return start_central(duration_ms, task_id);
}

static panio_ble_err_t finish_connect(void) {
  mock.central.connected = mock.central.result == PANIO_BLE_OK;
  return mock.central.result;
}

panio_err_t panio_hal_ble_connect_async(const uint8_t addr[6], uint8_t addr_type,
                                        uint32_t timeout_ms, uint8_t task_id,
                                        panio_ble_err_t *out_err) {
  if (central_op.pending || mock.central.connected) return PANIO_ERR_BUSY;
  if (addr_type > 3) return PANIO_ERR_INVALID;
  memcpy(mock.central.addr, addr, sizeof mock.central.addr);
  mock.central.addr_type = addr_type;
  mock.central.timeout_ms = timeout_ms;
  central_op.run = finish_connect;
  central_op.out_err = out_err;
  return start_central(0, task_id);
}

void panio_hal_ble_disconnect_central(void) { mock.central.connected = false; }
bool panio_hal_ble_central_is_connected(void) { return mock.central.connected; }

/* Like the HALs, this copies the UUIDs before it returns. */
static bool target(const char *service_uuid, const char *char_uuid, panio_ble_err_t *out_err) {
  if (central_op.pending) return false;
  snprintf(mock.central.service, MOCK_UUID, "%s", service_uuid);
  snprintf(mock.central.characteristic, MOCK_UUID, "%s", char_uuid);
  central_op.out_err = out_err;
  return true;
}

static panio_ble_err_t link_result(void) {
  if (!mock.central.connected) return PANIO_BLE_NOT_CONNECTED;
  if (*mock.central.service == '\0') return PANIO_BLE_INVALID_UUID;
  return mock.central.result;
}

static panio_ble_err_t finish_gatt_read(void) {
  panio_ble_err_t result = link_result();
  uint16_t len = mock.central.value_len;
  if (result != PANIO_BLE_OK) return result;
  if (mock.central.value == NULL) return PANIO_BLE_IO_ERROR;
  uint16_t copied = len < central_op.len ? len : central_op.len;
  if (copied) memcpy(central_op.buf, mock.central.value, copied);
  *central_op.out_len = len;
  return len > copied ? PANIO_BLE_BUFFER_OVERFLOW : PANIO_BLE_OK;
}

static panio_err_t start_gatt_read(uint8_t *buf, uint16_t cap, uint16_t *out_len, uint32_t delay_ms,
                                   uint8_t task_id) {
  central_op.run = finish_gatt_read;
  central_op.buf = buf;
  central_op.len = cap;
  central_op.out_len = out_len;
  return start_central(delay_ms, task_id);
}

panio_err_t panio_hal_ble_gatt_read_async(const char *service_uuid, const char *char_uuid,
                                          uint8_t *buf, uint16_t cap, uint16_t *out_len,
                                          uint8_t task_id, panio_ble_err_t *out_err) {
  if (!target(service_uuid, char_uuid, out_err)) return PANIO_ERR_BUSY;
  return start_gatt_read(buf, cap, out_len, 0, task_id);
}

static panio_ble_err_t finish_gatt_write(void) {
  panio_ble_err_t result = link_result();
  if (result == PANIO_BLE_OK) capture(&mock.central.tx, central_op.data, central_op.len);
  return result;
}

panio_err_t panio_hal_ble_gatt_write_async(const char *service_uuid, const char *char_uuid,
                                           const uint8_t *data, uint16_t len, bool with_response,
                                           uint8_t task_id, panio_ble_err_t *out_err) {
  if (!target(service_uuid, char_uuid, out_err)) return PANIO_ERR_BUSY;
  mock.central.with_response = with_response;
  central_op.run = finish_gatt_write;
  central_op.data = data;
  central_op.len = len;
  return start_central(0, task_id);
}

panio_err_t panio_hal_ble_gatt_subscribe_async(const char *service_uuid, const char *char_uuid,
                                               uint8_t *buf, uint16_t cap, uint16_t *out_len,
                                               uint32_t timeout_ms, uint8_t task_id,
                                               panio_ble_err_t *out_err) {
  if (!target(service_uuid, char_uuid, out_err)) return PANIO_ERR_BUSY;
  mock.central.timeout_ms = timeout_ms;
  return start_gatt_read(buf, cap, out_len, mock.central.value ? 0 : timeout_ms, task_id);
}
#endif

/* ---- Audio ---- */

#if defined(PANIO_USE_AUDIO) && PANIO_USE_AUDIO
panio_err_t panio_hal_audio_open(uint8_t slot, const panio_audio_cfg_t *cfg) {
  if (slot >= MOCK_AUDIO_SLOTS) return PANIO_ERR_INVALID;
  if (mock.audio[slot].open) return PANIO_ERR_BUSY;
  mock.audio[slot].cfg = *cfg;
  mock.audio[slot].open = true;
  return PANIO_OK;
}

void panio_hal_audio_close(uint8_t slot) { mock.audio[slot].open = false; }

static void finish_audio(uint8_t slot) {
  audio_op_t *op = &audio_ops[slot];
  mock_audio_t *audio = &mock.audio[slot];
  for (uint16_t i = 0; op->in && i < op->count; i++) op->in[i] = audio->next++;
  if (op->out) capture(&audio->played, (const uint8_t *)op->out, op->count * sizeof *op->out);
  *op->out_err = audio->open ? PANIO_OK : PANIO_ERR_BUS;
  op->pending = false;
}

static void finish_audio0(void) { finish_audio(0); }
static void finish_audio1(void) { finish_audio(1); }

static panio_err_t start_audio(uint8_t slot, audio_op_t op, uint8_t task_id) {
  const mock_audio_t *audio = &mock.audio[slot];
  if (!audio->open || !op.count || op.count % audio->cfg.channels) return PANIO_ERR_INVALID;
  if (audio_ops[slot].pending) return PANIO_ERR_BUSY;
  audio_ops[slot] = op;
  audio_ops[slot].pending = true;
  schedule((mock_irq_t){.at_ms = mock.now_ms + 1,
                        .event = {.type = PANIO_EVENT_TASK_WAKE, .id = task_id},
                        .finish = slot == 0 ? finish_audio0 : finish_audio1});
  return PANIO_OK;
}

panio_err_t panio_hal_audio_read_async(uint8_t slot, int16_t *samples, uint16_t count,
                                       uint8_t task_id, panio_err_t *out_err) {
  return start_audio(slot, (audio_op_t){.in = samples, .count = count, .out_err = out_err},
                     task_id);
}

panio_err_t panio_hal_audio_write_async(uint8_t slot, const int16_t *samples, uint16_t count,
                                        uint8_t task_id, panio_err_t *out_err) {
  return start_audio(slot, (audio_op_t){.out = samples, .count = count, .out_err = out_err},
                     task_id);
}
#endif

#if defined(PANIO_USE_PERSIST) && PANIO_USE_PERSIST && defined(PANIO_HOST_TEST)
#include <avr/eeprom.h>
uint8_t eeprom[E2END + 1];
uint8_t cuts[128][E2END + 1] = {{0}};
unsigned writes;
static unsigned busy;

uint32_t eeprom_read_dword(const uint32_t *address) {
  uint32_t word;
  memcpy(&word, eeprom + (uintptr_t)address, sizeof word);
  return word;
}

bool eeprom_is_ready(void) {
  if (!busy) return true;
  busy--;
  return false;
}

void eeprom_update_byte(uint8_t *address, uint8_t value) {
  require(!busy, "write before the EEPROM is ready");
  uint8_t *cell = eeprom + (uintptr_t)address;
  if (*cell == value) return;
  *cell = value;
  busy = 3;
  require(writes < 128, "too many writes");
  memcpy(cuts[writes++], eeprom, sizeof eeprom);
}
#endif
