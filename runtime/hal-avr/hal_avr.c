/* Bare-register HAL over avr-libc for ATmega328P, ATmega32U4 and ATmega4809 at 16 MHz.
 *
 * This file owns the transfer state machines; avr_classic.h and avr_mega0.h own the registers. */

#include "panio_hal.h"

#include <avr/interrupt.h>
#include <avr/io.h>
#include <avr/pgmspace.h>
#include <avr/sleep.h>

#ifndef F_CPU
#define F_CPU 16000000UL
#endif
_Static_assert(F_CPU == 16000000UL, "WS2812 and timebase timing assume 16 MHz");

#define LOG_BAUD 115200
#define I2C_TIMEOUT_MS 50 /* without progress on the bus, clock stretching included */
#define UART_RING 32
#define LOG_RING 32
#define NO_CHANNEL 0xFF
#define NO_SLOT 0xFF
#define SLOT(port, bit) ((uint8_t)((port) << 3 | (bit)))

typedef struct {
  uint8_t port;
  uint8_t bit;
  uint8_t mask;
} avr_pin_t;

/* owner is task_id + 1, 0 = idle */
static struct {
  uint16_t *out_value;
  volatile uint8_t owner;
} adc;

static struct {
  const uint8_t *tx;
  uint8_t *rx;
  panio_err_t *out_err;
  uint16_t tx_left;
  uint16_t rx_left;
  uint8_t addr;
  uint8_t timeout_ms;
  volatile uint8_t owner;
} i2c;

static struct {
  const uint8_t *tx;
  uint8_t *rx;
  panio_err_t *out_err;
  size_t left;
  uint8_t cs;
  volatile uint8_t owner;
} spi;

static struct {
  const uint8_t *tx;
  panio_err_t *out_err;
  uint16_t left;
  volatile uint8_t owner;
} uart_tx;

static struct {
  uint8_t *rx;
  uint16_t *out_len;
  panio_err_t *out_err;
  uint16_t cap;
  uint8_t pending_err;
  volatile uint8_t owner;
} uart_rx;

static uint8_t uart_ring[UART_RING];
static uint8_t uart_head, uart_tail; /* free-running */
static char log_ring[LOG_RING];
static volatile uint8_t log_head, log_tail; /* free-running */
static bool log_active;                     /* a byte was sent, so the transmitter reports its end */

static volatile bool woken; /* an event was pushed since the CPU went to sleep */

/* Upcalls from the register layer's ISRs. */
static void scan_edges(void);
static void adc_complete(uint16_t raw);
static void i2c_complete(panio_err_t err);
static void spi_next(uint8_t received);
static void uart_receive(uint8_t byte);
static void uart_receive_error(panio_err_t err);
static void uart_service(void);
static void log_service(void);

/* Pulse width in timer steps: 0 is always low, `steps` is always high. */
static uint32_t pwm_level(uint16_t duty, uint32_t steps) { return (duty * steps + 65535) >> 16; }

#if defined(__AVR_ATmega4809__)
__attribute__((naked, used, section(".init3"))) static void save_reset_flags(void) {
  uint8_t flags = RSTCTRL.RSTFR;
  GPIOR0 = flags;
  RSTCTRL.RSTFR = flags;
}

#include "avr_mega0.h"
#elif defined(__AVR_ATmega328P__) || defined(__AVR_ATmega32U4__)
#include "avr_classic.h"
#else
#error "unsupported AVR MCU"
#endif

/* ---- Interrupts & events ---- */

uint32_t panio_hal_irq_save(void) {
  uint8_t state = SREG;
  cli();
  return state;
}

void panio_hal_irq_restore(uint32_t state) { SREG = (uint8_t)state; }

void panio_avr_push(panio_isr_event_t event) {
  panio_rt_isr_push(event);
  woken = true;
}

static void complete(volatile uint8_t *owner, panio_err_t *out_err, panio_err_t err) {
  uint8_t task_id = (uint8_t)(*owner - 1);
  if (out_err != NULL) *out_err = err;
  *owner = 0;
  panio_avr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
}

/* ---- Clock & sleep ---- */

static uint32_t alarm_ms;
static bool alarm_armed;

static void i2c_check_timeout(void) {
  if (i2c.owner == 0 || --i2c.timeout_ms > 0) return;
  i2c_abort();
  i2c_complete(PANIO_ERR_TIMEOUT);
}

ISR(TICK_VECTOR) {
  tick_clear();
  clock_advance();
  i2c_check_timeout();
  if (EDGES_POLLED) scan_edges();
}

void panio_hal_init(void) {
  cli();
  avr_board_init();
  timebase_init();
  set_sleep_mode(SLEEP_MODE_IDLE);
  sei();
}

uint32_t panio_hal_now_ms(void) {
  uint32_t irq = panio_hal_irq_save();
  uint32_t now = clock_ms;
  panio_hal_irq_restore(irq);
  return now;
}

uint32_t panio_hal_now_us(void) {
  uint32_t irq = panio_hal_irq_save();
  uint32_t now = clock_us_locked();
  panio_hal_irq_restore(irq);
  return now;
}

void panio_hal_arm_alarm_ms(uint32_t target_ms) {
  alarm_ms = target_ms;
  alarm_armed = true;
}

static bool take_due_alarm(void) {
  if (!alarm_armed || (int32_t)(clock_ms - alarm_ms) < 0) return false;
  alarm_armed = false;
  return true;
}

/* The tick interrupt ends CPU sleep every millisecond but only a due alarm or an event returns.
 * sei takes effect after the next instruction, so a pending IRQ cannot slip in before sleep. */
void panio_hal_sleep_until_irq(void) {
  woken = false;
  while (!woken && !take_due_alarm()) {
    sleep_enable();
    sei();
    sleep_cpu();
    sleep_disable();
    cli();
  }
}

/* ---- GPIO ---- */

static uint8_t open_drain[AVR_PORTS];
static uint8_t edge_rise[AVR_PORTS];
static uint8_t edge_fall[AVR_PORTS];
static uint8_t edge_level[AVR_PORTS];

static bool find_pin(uint8_t id, avr_pin_t *pin) {
  if (id >= sizeof pin_slots) return false;
  uint8_t slot = pgm_read_byte(&pin_slots[id]);
  if (slot == NO_SLOT) return false;
  pin->port = slot >> 3;
  pin->bit = slot & 7;
  pin->mask = (uint8_t)_BV(pin->bit);
  return true;
}

static void write_pin(avr_pin_t pin, bool level) {
  if ((open_drain[pin.port] & pin.mask) == 0) {
    pin_drive(pin, level);
  } else if (level) {
    pin_release(pin);
  } else {
    pin_drive(pin, false);
    pin_output(pin);
  }
}

static void configure_gpio(uint8_t id, panio_gpio_mode_t mode, panio_gpio_pull_t pull,
                           bool initial_high) {
  avr_pin_t pin;
  if (!find_pin(id, &pin)) return;
  uint32_t irq = panio_hal_irq_save();
  pin_pull_up(pin, pull == PANIO_GPIO_PULL_UP && mode != PANIO_GPIO_OUTPUT);
  if (mode != PANIO_GPIO_OUTPUT) pin_release(pin);
  pwm_release(id);
  open_drain[pin.port] &= (uint8_t)~pin.mask;
  if (mode == PANIO_GPIO_OPEN_DRAIN) open_drain[pin.port] |= pin.mask;
  if (mode == PANIO_GPIO_OUTPUT) {
    pin_drive(pin, initial_high);
    pin_output(pin);
  }
  panio_hal_irq_restore(irq);
}

void panio_avr_output(uint8_t id, bool initial_high) {
  configure_gpio(id, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE, initial_high);
}

/* Outputs start low, open-drain pins start released. AVR has no pull-downs. */
void panio_hal_gpio_configure(uint8_t id, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  configure_gpio(id, mode, pull, false);
}

bool panio_hal_gpio_read(uint8_t id) {
  avr_pin_t pin;
  return find_pin(id, &pin) && (port_read(pin.port) & pin.mask);
}

void panio_hal_gpio_write(uint8_t id, bool level) {
  avr_pin_t pin;
  if (!find_pin(id, &pin)) return;
  uint32_t irq = panio_hal_irq_save();
  write_pin(pin, level);
  panio_hal_irq_restore(irq);
}

void panio_hal_gpio_toggle(uint8_t id) {
  avr_pin_t pin;
  if (!find_pin(id, &pin)) return;
  uint32_t irq = panio_hal_irq_save();
  bool drains = open_drain[pin.port] & pin.mask;
  write_pin(pin, drains ? pin_is_driven(pin) : !pin_latch(pin));
  panio_hal_irq_restore(irq);
}

static void set_watch(uint8_t *masks, avr_pin_t pin, uint8_t on) {
  masks[pin.port] &= (uint8_t)~pin.mask;
  if (on) masks[pin.port] |= pin.mask;
}

void panio_hal_gpio_watch_edge(uint8_t id, panio_gpio_edge_t edge) {
  avr_pin_t pin;
  if (!find_pin(id, &pin)) return;
  uint32_t irq = panio_hal_irq_save();
  set_watch(edge_level, pin, port_read(pin.port) & pin.mask);
  set_watch(edge_rise, pin, edge & PANIO_GPIO_EDGE_RISE);
  set_watch(edge_fall, pin, edge & PANIO_GPIO_EDGE_FALL);
  edge_irq(pin, edge != PANIO_GPIO_EDGE_NONE);
  panio_hal_irq_restore(irq);
}

static void push_edges(uint8_t port, uint8_t fired, uint8_t levels, uint16_t now_us) {
  for (uint8_t id = 0; id < sizeof pin_slots; id++) {
    uint8_t slot = pgm_read_byte(&pin_slots[id]);
    if (slot >> 3 != port) continue;
    uint8_t mask = (uint8_t)_BV(slot & 7);
    if ((fired & mask) == 0) continue;
    panio_avr_push((panio_isr_event_t){.type = PANIO_EVENT_GPIO_EDGE,
                                       .id = id,
                                       .arg0 = (levels & mask) != 0,
                                       .arg1 = now_us});
  }
}

static void scan_edges(void) {
  uint16_t now_us = (uint16_t)clock_us_locked();
  edges_ack();
  for (uint8_t port = 0; port < AVR_PORTS; port++) {
    if ((edge_rise[port] | edge_fall[port]) == 0) continue;
    uint8_t levels = port_read(port);
    uint8_t changed = levels ^ edge_level[port];
    edge_level[port] = levels;
    uint8_t fired = changed & ((levels & edge_rise[port]) | (~levels & edge_fall[port]));
    if (fired != 0) push_edges(port, fired, levels, now_us);
  }
}

/* ---- PWM ---- */

panio_err_t panio_hal_pwm_configure(uint8_t id, uint32_t freq_hz) {
  avr_pin_t pin;
  if (!find_pin(id, &pin) || freq_hz == 0) return PANIO_ERR_INVALID;
  uint32_t irq = panio_hal_irq_save();
  panio_err_t err = pwm_claim(id, freq_hz);
  if (err == PANIO_OK) {
    open_drain[pin.port] &= (uint8_t)~pin.mask;
    if (!pwm_apply(id, 0)) pin_drive(pin, false);
    pin_output(pin);
  }
  panio_hal_irq_restore(irq);
  return err;
}

void panio_hal_pwm_set_duty_u16(uint8_t id, uint16_t duty) {
  avr_pin_t pin;
  if (!find_pin(id, &pin)) return;
  uint32_t irq = panio_hal_irq_save();
  if (!pwm_apply(id, duty)) pin_drive(pin, false);
  panio_hal_irq_restore(irq);
}

void panio_hal_pwm_stop(uint8_t id) {
  panio_hal_pwm_set_duty_u16(id, 0);
  uint32_t irq = panio_hal_irq_save();
  pwm_release(id);
  panio_hal_irq_restore(irq);
}

/* ---- ADC ---- */

panio_err_t panio_hal_adc_read_async(uint8_t pin, uint8_t task_id, uint16_t *out_value) {
  uint8_t channel = adc_channel(pin);
  if (channel == NO_CHANNEL) return PANIO_ERR_INVALID;
  if (adc.owner != 0) return PANIO_ERR_BUSY;
  adc.out_value = out_value;
  adc.owner = (uint8_t)(task_id + 1);
  adc_start(channel);
  return PANIO_OK;
}

static void adc_complete(uint16_t raw) {
  *adc.out_value = (uint16_t)(raw << 6 | raw >> 4);
  complete(&adc.owner, NULL, PANIO_OK);
}

/* ---- I2C ---- */

panio_err_t panio_hal_i2c_configure(uint8_t bus, uint8_t sda, uint8_t scl, uint32_t freq_hz) {
  if (bus != 0 || sda != PIN_SDA || scl != PIN_SCL || freq_hz < 10000) return PANIO_ERR_INVALID;
  if (i2c.owner != 0) return PANIO_ERR_BUSY;
  panio_hal_gpio_configure(sda, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  panio_hal_gpio_configure(scl, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  i2c_enable(freq_hz < 400000 ? freq_hz : 400000);
  return PANIO_OK;
}

static void i2c_complete(panio_err_t err) { complete(&i2c.owner, i2c.out_err, err); }

panio_err_t panio_hal_i2c_write_read_async(uint8_t bus, uint8_t addr, const uint8_t *tx,
                                           uint16_t tx_len, uint8_t *rx, uint16_t rx_len,
                                           uint8_t task_id, panio_err_t *out_err) {
  if (bus != 0 || addr > 0x7F || (tx_len == 0 && rx_len == 0)) return PANIO_ERR_INVALID;
  if (!i2c_ready()) return PANIO_ERR_INVALID;
  if (i2c.owner != 0) return PANIO_ERR_BUSY;
  i2c.tx = tx;
  i2c.tx_left = tx_len;
  i2c.rx = rx;
  i2c.rx_left = rx_len;
  i2c.addr = addr;
  i2c.out_err = out_err;
  i2c.timeout_ms = I2C_TIMEOUT_MS;
  i2c.owner = (uint8_t)(task_id + 1);
  if (i2c_begin()) return PANIO_OK;
  i2c.owner = 0;
  return PANIO_ERR_BUS;
}

panio_err_t panio_hal_i2c_write_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t tx_len,
                                      uint8_t task_id, panio_err_t *out_err) {
  return panio_hal_i2c_write_read_async(bus, addr, tx, tx_len, NULL, 0, task_id, out_err);
}

panio_err_t panio_hal_i2c_read_async(uint8_t bus, uint8_t addr, uint8_t *rx, uint16_t rx_len,
                                     uint8_t task_id, panio_err_t *out_err) {
  return panio_hal_i2c_write_read_async(bus, addr, NULL, 0, rx, rx_len, task_id, out_err);
}

/* ---- SPI ---- */

/* The clock is the fastest supported one that does not exceed freq_hz. */
panio_err_t panio_hal_spi_configure(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck,
                                    uint8_t cs, uint32_t freq_hz, uint8_t mode) {
  bool pins_ok = mosi == PIN_MOSI && sck == PIN_SCK && (miso == PIN_MISO || miso == PANIO_PIN_NONE);
  if (bus != 0 || !pins_ok || mode > 3) return PANIO_ERR_INVALID;
  if (spi.owner != 0) return PANIO_ERR_BUSY;
  /* Classic AVR drops out of master mode when SS is an input and reads low. */
  uint8_t outputs[] = {PIN_SS, cs, mosi, sck};
  for (uint8_t i = 0; i < sizeof outputs; i++) {
    panio_avr_output(outputs[i], i < 2);
  }
  if (!spi_enable(freq_hz, mode)) return PANIO_ERR_INVALID;
  if (miso == PIN_MISO) panio_hal_gpio_configure(miso, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  spi.cs = cs;
  return PANIO_OK;
}

panio_err_t panio_hal_spi_transfer_async(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                         uint8_t task_id, panio_err_t *out_err) {
  if (bus != 0 || !spi_ready() || len == 0) return PANIO_ERR_INVALID;
  if (spi.owner != 0) return PANIO_ERR_BUSY;
  spi.tx = tx + 1;
  spi.rx = rx;
  spi.left = len;
  spi.out_err = out_err;
  spi.owner = (uint8_t)(task_id + 1);
  panio_hal_gpio_write(spi.cs, false);
  spi_send(*tx);
  return PANIO_OK;
}

panio_err_t panio_hal_spi_write_async(uint8_t bus, const uint8_t *tx, size_t len, uint8_t task_id,
                                      panio_err_t *out_err) {
  return panio_hal_spi_transfer_async(bus, tx, NULL, len, task_id, out_err);
}

static void spi_next(uint8_t received) {
  if (spi.rx != NULL) *spi.rx++ = received;
  if (--spi.left > 0) {
    spi_send(*spi.tx++);
    return;
  }
  panio_hal_gpio_write(spi.cs, true);
  complete(&spi.owner, spi.out_err, PANIO_OK);
}

/* ---- UART ---- */

panio_err_t panio_hal_uart_configure(uint8_t bus, uint8_t tx, uint8_t rx, uint32_t baud) {
  if (bus != 0 || tx != PIN_UART_TX || rx != PIN_UART_RX || baud == 0) return PANIO_ERR_INVALID;
  if (uart_tx.owner != 0 || uart_rx.owner != 0) return PANIO_ERR_BUSY;
  panio_hal_gpio_configure(rx, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  panio_hal_gpio_configure(tx, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_write(tx, true);
  return uart_enable(baud) ? PANIO_OK : PANIO_ERR_INVALID;
}

panio_err_t panio_hal_uart_write_async(uint8_t bus, const uint8_t *tx, uint16_t tx_len,
                                       uint8_t task_id, panio_err_t *out_err) {
  if (bus != 0 || !uart_ready() || tx_len == 0) return PANIO_ERR_INVALID;
  if (uart_tx.owner != 0) return PANIO_ERR_BUSY;
  uart_tx.tx = tx;
  uart_tx.left = tx_len;
  uart_tx.out_err = out_err;
  uint32_t irq = panio_hal_irq_save();
  uart_tx.owner = (uint8_t)(task_id + 1);
  uart_tx_irq(true);
  panio_hal_irq_restore(irq);
  return PANIO_OK;
}

/* Called when the transmitter can take a byte. */
static void uart_service(void) {
  if (uart_tx.owner == 0) {
    uart_tx_irq(false);
    return;
  }
#if LOG_SHARES_UART
  log_send(*uart_tx.tx++);
#else
  uart_send(*uart_tx.tx++);
  USART1.STATUS = USART_TXCIF_bm;
#endif
  if (--uart_tx.left == 0) complete(&uart_tx.owner, uart_tx.out_err, PANIO_OK);
}

static void finish_uart_read(void) {
  uint16_t len = 0;
  for (; len < uart_rx.cap && uart_tail != uart_head; len++) {
    uart_rx.rx[len] = uart_ring[uart_tail++ % UART_RING];
  }
  panio_err_t err = (panio_err_t)uart_rx.pending_err;
  uart_rx.pending_err = PANIO_OK;
  *uart_rx.out_len = len;
  complete(&uart_rx.owner, uart_rx.out_err, err);
}

/* A receive error completes the read that follows it, together with the bytes that did arrive. */
panio_err_t panio_hal_uart_read_async(uint8_t bus, uint8_t *rx, uint16_t cap, uint16_t *out_len,
                                      uint8_t task_id, panio_err_t *out_err) {
  if (bus != 0 || !uart_ready() || cap == 0) return PANIO_ERR_INVALID;
  if (uart_rx.owner != 0) return PANIO_ERR_BUSY;
  uart_rx.rx = rx;
  uart_rx.cap = cap;
  uart_rx.out_len = out_len;
  uart_rx.out_err = out_err;
  uint32_t irq = panio_hal_irq_save();
  uart_rx.owner = (uint8_t)(task_id + 1);
  if (uart_head != uart_tail || uart_rx.pending_err != PANIO_OK) finish_uart_read();
  panio_hal_irq_restore(irq);
  return PANIO_OK;
}

static void uart_receive_error(panio_err_t err) {
  uart_rx.pending_err = (uint8_t)err;
  if (uart_rx.owner != 0) finish_uart_read();
}

static void uart_receive(uint8_t byte) {
  if ((uint8_t)(uart_head - uart_tail) == UART_RING) {
    uart_receive_error(PANIO_ERR_OVERRUN);
    return;
  }
  uart_ring[uart_head++ % UART_RING] = byte;
  if (uart_rx.owner != 0) finish_uart_read();
}

/* ---- Log: one line per message; buffered, blocks only while the ring is full ---- */

static void log_service(void) {
  if (LOG_SHARES_UART && uart_tx.owner != 0) {
    uart_service();
  } else if (log_tail != log_head) {
    log_send((uint8_t)log_ring[log_tail++ % LOG_RING]);
  } else {
    log_tx_irq(false);
  }
}

static void log_put(char byte) {
  uint32_t irq = panio_hal_irq_save();
  /* Polling keeps this working for callers that have IRQs masked. */
  while ((uint8_t)(log_head - log_tail) == LOG_RING) {
    if (log_can_send()) log_service();
    panio_hal_irq_restore(irq);
    cli();
  }
  log_ring[log_head++ % LOG_RING] = byte;
  log_tx_irq(true);
  panio_hal_irq_restore(irq);
}

void panio_hal_uart_log(const char *msg) {
  if (!log_ready()) log_enable();
  while (*msg != '\0') log_put(*msg++);
  log_put('\n');
}

void panio_hal_uart_log_p(PGM_P msg) {
  if (!log_ready()) log_enable();
  for (char byte = pgm_read_byte(msg); byte != '\0'; byte = pgm_read_byte(++msg)) log_put(byte);
  log_put('\n');
}

/* Polls with IRQs masked, and does not wait for an async write that owns the shared USART. */
static void log_flush(void) {
  cli();
  log_tx_irq(false);
  if (!log_ready()) return;
  while (log_tail != log_head) {
    if (log_can_send()) log_send((uint8_t)log_ring[log_tail++ % LOG_RING]);
  }
  while (log_active && !log_sent()) {
  }
}

_Noreturn void panio_hal_reset(void) {
  log_flush();
  mcu_reset();
}

/* ---- Cold-boot sleep ---- */

#define SLEEP_MARKER 0xA510u
static volatile uint16_t sleep_marker __attribute__((section(".noinit")));

#if defined(__AVR_ATmega4809__)
#define POWER_ON_FLAG RSTCTRL_PORF_bm
#define BROWNOUT_FLAG RSTCTRL_BORF_bm
#define WATCHDOG_FLAG RSTCTRL_WDRF_bm
#else
#define POWER_ON_FLAG _BV(PORF)
#define BROWNOUT_FLAG _BV(BORF)
#define WATCHDOG_FLAG _BV(WDRF)
#endif

static panio_wake_reason_t boot_reason(void) {
  uint16_t marker = sleep_marker;
  sleep_marker = 0;
  if (GPIOR0 & POWER_ON_FLAG) return PANIO_WAKE_POWER_ON;
  if (GPIOR0 & BROWNOUT_FLAG) return PANIO_WAKE_BROWNOUT;
  /* Some bootloaders hand off with MCUSR already cleared. */
  if ((GPIOR0 & WATCHDOG_FLAG) || !GPIOR0) {
    if (marker == (SLEEP_MARKER | PANIO_WAKE_TIMER)) return PANIO_WAKE_TIMER;
    if (marker == (SLEEP_MARKER | PANIO_WAKE_PIN)) return PANIO_WAKE_PIN;
  }
  return GPIOR0 & WATCHDOG_FLAG ? PANIO_WAKE_WATCHDOG : PANIO_WAKE_RESET;
}

panio_wake_reason_t panio_hal_wake_reason(void) {
  static uint8_t reason;
  if (!reason) reason = (uint8_t)boot_reason() + 1;
  return (panio_wake_reason_t)(reason - 1);
}

#if defined(__AVR_ATmega4809__)
static void irqs_stop(void) {
  USART1.CTRLB = USART3.CTRLB = 0;
  TCB2.INTCTRL = TCB2.CTRLA = 0;
  ADC0.CTRLA = TCB3.CTRLA = SPI0.CTRLA = TWI0.MCTRLA = 0;
  for (avr_pin_t pin = {0}; pin.port < AVR_PORTS; pin.port++) {
    for (pin.bit = 0; pin.bit < 8; pin.bit++) edge_irq(pin, false);
  }
  edges_ack();
}

static uint8_t arm_wake_pin(avr_pin_t pin, bool level) {
  (void)level;
  edge_irq(pin, true);
  return SLEEP_MODE_PWR_DOWN;
}
#endif

static void sleep_flush(void) {
  cli();
  while (uart_tx.owner) {
#if LOG_SHARES_UART
    if (log_can_send()) uart_service();
#else
    if (USART1.STATUS & USART_DREIF_bm) uart_service();
#endif
  }
  log_flush();
#if defined(__AVR_ATmega4809__)
  if (uart_tx.tx) while (!(USART1.STATUS & USART_TXCIF_bm)) {}
#endif
  irqs_stop();
}

#if defined(__AVR_ATmega4809__)
/* The 4809 watchdog can only reset. Its RTC periodic interrupt runs in power-down. */
ISR(RTC_PIT_vect, ISR_NAKED) {
  /* Acknowledge and signal the sleeping CPU without touching SREG. */
  __asm__ volatile("push r24\n"
                   "ldi r24, %[flag]\n"
                   "sts %[flags], r24\n"
                   "out %[done], r24\n"
                   "pop r24\n"
                   "reti"
                   :: [flag] "M"(RTC_PI_bm), [flags] "n"(_SFR_MEM_ADDR(RTC.PITINTFLAGS)),
                      [done] "I"(_SFR_IO_ADDR(GPIOR0)));
}

typedef struct {
  uint32_t ms;
  uint16_t ticks;
} sleep_timer_t;

/* The write takes up to three 32 kHz cycles to arrive, and power-down would cut it off. */
static void set_pit(uint8_t control) {
  RTC.PITCTRLA = control;
  while (RTC.PITSTATUS & RTC_CTRLBUSY_bm) {}
}

/* Convert only the fractional second to 1/1024 s ticks, rounding once. */
static bool arm_sleep_timer(sleep_timer_t *timer) {
  if (timer->ms >= 1000) {
    timer->ms -= 1000;
    timer->ticks = 1024;
  } else if (timer->ms) {
    timer->ticks = (uint16_t)((timer->ms * 1024 + 999) / 1000);
    timer->ms = 0;
  }
  if (!timer->ticks) return false;
  uint8_t period = RTC_PERIOD_CYC32768_gc;
  uint16_t chunk = 1024;
  while (chunk > timer->ticks) {
    chunk >>= 1;
    period -= 1 << RTC_PERIOD_gp;
  }
  set_pit(0);
  RTC.PITINTFLAGS = RTC_PI_bm;
  RTC.PITINTCTRL = RTC_PI_bm;
  set_pit(period | RTC_PITEN_bm);
  timer->ticks -= chunk;
  return true;
}

static _Noreturn void sleep_reset(void) {
  set_pit(0);
  while (WDT.STATUS & WDT_SYNCBUSY_bm) {}
  _PROTECTED_WRITE(WDT.CTRLA, WDT_PERIOD_8CLK_gc);
  for (;;) {}
}
#else
ISR(WDT_vect, ISR_NAKED) {
  __asm__ volatile("sbi %0, 0\nreti" :: "I"(_SFR_IO_ADDR(GPIOR0)));
}

typedef struct {
  uint32_t ms;
} sleep_timer_t;

static bool arm_sleep_timer(sleep_timer_t *timer) {
  if (!timer->ms) return false;
  uint8_t period = WDTO_8S;
  uint16_t chunk = 8000;
  while (period && chunk > timer->ms) {
    chunk >>= 1;
    period--;
  }
  uint8_t config = _BV(WDIF) | _BV(WDIE) | (period & 7);
  if (period & 8) config |= _BV(WDP3);
  wdt_reset();
  WDTCSR = _BV(WDCE) | _BV(WDE);
  WDTCSR = config;
  timer->ms = timer->ms > chunk ? timer->ms - chunk : 0;
  return true;
}

static _Noreturn void sleep_reset(void) { mcu_reset(); }
#endif

static void sleep_until_wake(const panio_sleep_cfg_t *cfg) {
  avr_pin_t pin;
  bool armed = find_pin(cfg->wake_pin, &pin);
  bool level = cfg->wake_level == PANIO_WAKE_LEVEL_HIGH;
  uint8_t mode = SLEEP_MODE_PWR_DOWN;
  if (armed) {
    pin_release(pin);
    mode = arm_wake_pin(pin, level);
  }
  sleep_timer_t timer = {.ms = cfg->timer_ms};
  arm_sleep_timer(&timer);
  set_sleep_mode(mode);
  GPIOR0 = 0;
  for (;;) {
    if (armed && !!(port_read(pin.port) & pin.mask) == level) {
      sleep_marker = SLEEP_MARKER | PANIO_WAKE_PIN;
      return;
    }
    if (GPIOR0) {
      if (!arm_sleep_timer(&timer)) {
        sleep_marker = SLEEP_MARKER | PANIO_WAKE_TIMER;
        return;
      }
      GPIOR0 = 0;
    }
    sleep_enable();
    sei();
    sleep_cpu();
    cli();
    sleep_disable();
  }
}

_Noreturn void panio_hal_deep_sleep(const panio_sleep_cfg_t *cfg) {
  sleep_flush();
  sleep_until_wake(cfg);
  sleep_reset();
}

/* ---- NeoPixel: bit-banged with IRQs masked, 20 cycles (1.25 us) per bit ----
 * High for 5 cycles (312 ns) is a 0, high for 12 cycles (750 ns) is a 1. */

static void ws2812_send_byte(volatile uint8_t *port, uint8_t high, uint8_t low, uint8_t byte) {
  uint8_t bits = 8;
  __asm__ volatile(
      "1:\n"
      "st %a[port], %[high]\n" WS_STORE_PAD
      "nop\n"
      "nop\n"
      "sbrs %[byte], 7\n"
      "st %a[port], %[low]\n"
      "lsl %[byte]\n"
      "nop\n"
      "nop\n"
      "nop\n"
      "nop\n"
      "nop\n"
      "st %a[port], %[low]\n" WS_STORE_PAD
      "nop\n"
      "nop\n"
      "nop\n"
      "dec %[bits]\n"
      "brne 1b\n"
      : [byte] "+r"(byte), [bits] "+r"(bits)
      : [port] "e"(port), [high] "r"(high), [low] "r"(low));
}

static void wire_order(panio_neopixel_order_t order, uint8_t *first, uint8_t *second) {
  bool green_first = order == PANIO_NEOPIXEL_GRB || order == PANIO_NEOPIXEL_GRBW;
  *first = green_first ? 1 : 0;
  *second = green_first ? 0 : 1;
}

static void ws2812_send(avr_pin_t pin, const uint8_t *pixel, uint16_t len,
                        panio_neopixel_order_t order) {
  volatile uint8_t *port = port_out(pin.port);
  uint8_t low = *port & (uint8_t)~pin.mask;
  uint8_t high = low | pin.mask;
  uint8_t stride = order >= PANIO_NEOPIXEL_GRBW ? 4 : 3;
  uint8_t first, second;
  wire_order(order, &first, &second);
  for (; len >= stride; len -= stride, pixel += stride) {
    ws2812_send_byte(port, high, low, pixel[first]);
    ws2812_send_byte(port, high, low, pixel[second]);
    ws2812_send_byte(port, high, low, pixel[2]);
    if (stride == 4) ws2812_send_byte(port, high, low, pixel[3]);
    /* The masked tick interrupt would lose all but one tick of a long frame. */
    if (tick_pending()) {
      tick_clear();
      clock_advance();
    }
  }
}

panio_err_t panio_hal_neopixel_write_async(uint8_t id, const uint8_t *buf, uint16_t len,
                                           panio_neopixel_order_t order, uint8_t task_id) {
  avr_pin_t pin;
  if (!find_pin(id, &pin) || order > PANIO_NEOPIXEL_RGBW) return PANIO_ERR_INVALID;
  if (len % (order >= PANIO_NEOPIXEL_GRBW ? 4 : 3) != 0) return PANIO_ERR_INVALID;
  panio_hal_gpio_configure(id, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  uint32_t irq = panio_hal_irq_save();
  ws2812_send(pin, buf, len, order);
  panio_avr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
  panio_hal_irq_restore(irq);
  return PANIO_OK;
}
