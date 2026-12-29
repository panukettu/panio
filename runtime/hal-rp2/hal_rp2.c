/* HAL over the Pico SDK for RP2040 and RP2350.
 *
 * Every transfer completes on the core that started it: its interrupt is enabled there when the
 * operation starts, so panio_rt_isr_push reaches the right executor. */

#include "hal_rp2_internal.h"

#include <string.h>

#include "hardware/adc.h"
#include "hardware/claim.h"
#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/gpio.h"
#include "hardware/i2c.h"
#include "hardware/irq.h"
#include "hardware/pll.h"
#include "hardware/pwm.h"
#include "hardware/rosc.h"
#include "hardware/spi.h"
#include "hardware/sync.h"
#include "hardware/timer.h"
#include "hardware/uart.h"
#include "hardware/watchdog.h"
#include "hardware/xosc.h"
#if PICO_RP2040
#include "hardware/structs/vreg_and_chip_reset.h"
#else
#include "hardware/powman.h"
#endif
#include "pico/multicore.h"
#include "pico/stdio/driver.h"
#include "pico/stdio_usb.h"
#include "tusb.h"

#ifdef PANIO_BOARD_CYW43
#include "pico/cyw43_arch.h"
#endif

#define WIRELESS_LED_PIN 64 /* CYW43 WL_GPIO0, not a chip GPIO */
#define BUSES 2
#define CORES 2
#define MIN_BUS_HZ 10000
#define I2C_FIFO 16
#define I2C_TIMEOUT_MARGIN_US 100000
#define UART_RING 128
#define NEOPIXEL_CHUNK 64
#define NEOPIXEL_BIT_CYCLES 16
#define NEOPIXEL_BIT_HZ 800000
#define NEOPIXEL_LATCH_US 300
#define LOG_FLUSH_US 50000
#define LOG_LAST_PACKET_US 10000
#define SHORT_ALARM_MS 2

/* ---- One spinlock across both cores; not recursive, so no C11 atomics while holding it ---- */

static uint32_t atomic_lock(void) {
  return spin_lock_blocking(spin_lock_instance(PICO_SPINLOCK_ID_ATOMIC));
}

static void atomic_unlock(uint32_t irq) {
  spin_unlock(spin_lock_instance(PICO_SPINLOCK_ID_ATOMIC), irq);
}

/* ---- C11 atomics for Cortex-M0+, which has no exclusive access instructions ---- */

#if defined(__ARM_ARCH_6M__)

#define ATOMIC_FETCH(size, type, name, expression)                                 \
  type __atomic_fetch_##name##_##size(volatile void *ptr, type value, int order) { \
    (void)order;                                                                   \
    volatile type *target = ptr;                                                   \
    uint32_t irq = atomic_lock();                                                  \
    type old = *target;                                                            \
    *target = (type)(expression);                                                  \
    atomic_unlock(irq);                                                            \
    return old;                                                                    \
  }

#define ATOMIC_OPERATIONS(size, type)                                                     \
  type __atomic_load_##size(const volatile void *ptr, int order) {                        \
    (void)order;                                                                          \
    type value = *(const volatile type *)ptr;                                             \
    __dmb();                                                                              \
    return value;                                                                         \
  }                                                                                       \
  void __atomic_store_##size(volatile void *ptr, type value, int order) {                 \
    (void)order;                                                                          \
    uint32_t irq = atomic_lock();                                                         \
    *(volatile type *)ptr = value;                                                        \
    atomic_unlock(irq);                                                                   \
  }                                                                                       \
  type __atomic_exchange_##size(volatile void *ptr, type value, int order) {              \
    (void)order;                                                                          \
    uint32_t irq = atomic_lock();                                                         \
    type old = *(volatile type *)ptr;                                                     \
    *(volatile type *)ptr = value;                                                        \
    atomic_unlock(irq);                                                                   \
    return old;                                                                           \
  }                                                                                       \
  bool __atomic_compare_exchange_##size(volatile void *ptr, void *expected, type desired, \
                                        bool weak, int success, int failure) {            \
    (void)weak, (void)success, (void)failure;                                             \
    uint32_t irq = atomic_lock();                                                         \
    type old = *(volatile type *)ptr;                                                     \
    bool matches = old == *(type *)expected;                                              \
    if (matches) *(volatile type *)ptr = desired;                                         \
    else *(type *)expected = old;                                                         \
    atomic_unlock(irq);                                                                   \
    return matches;                                                                       \
  }                                                                                       \
  ATOMIC_FETCH(size, type, add, old + value)                                              \
  ATOMIC_FETCH(size, type, sub, old - value)                                              \
  ATOMIC_FETCH(size, type, and, old &value)                                               \
  ATOMIC_FETCH(size, type, or, old | value)                                               \
  ATOMIC_FETCH(size, type, xor, old ^ value)

ATOMIC_OPERATIONS(1, uint8_t)
ATOMIC_OPERATIONS(2, uint16_t)
ATOMIC_OPERATIONS(4, unsigned int)

#endif

/* ---- SDK assertions: the stock handler would link printf ---- */

void __attribute__((noreturn)) panic(const char *fmt, ...) {
  (void)fmt;
  for (;;) __breakpoint();
}

/* ---- Interrupts & events ---- */

/* owner is task_id + 1, 0 = idle */
typedef struct {
  volatile uint8_t owner;
  panio_err_t *out_err;
} operation_t;

uint32_t panio_hal_irq_save(void) { return save_and_disable_interrupts(); }
void panio_hal_irq_restore(uint32_t state) { restore_interrupts(state); }

static void complete(operation_t *op, panio_err_t err) {
  uint8_t task_id = (uint8_t)(op->owner - 1);
  if (op->out_err != NULL) *op->out_err = err;
  __dmb();
  op->owner = 0;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
}

static void begin(operation_t *op, uint8_t task_id, panio_err_t *out_err) {
  op->out_err = out_err;
  op->owner = (uint8_t)(task_id + 1);
}

/* ---- Clock: one hardware alarm per core serves the executor and the HAL's own deadlines ---- */

enum { DEADLINE_EXECUTOR, DEADLINE_I2C0, DEADLINE_I2C1, DEADLINE_NEOPIXEL, DEADLINES };

/* Register callbacks with deadlines so unused drivers can be discarded at link time. */
typedef void (*deadline_cb_t)(uint slot);
static uint64_t deadlines[CORES][DEADLINES]; /* us since boot, 0 = none */
static deadline_cb_t deadline_callbacks[CORES][DEADLINES];
static uint core_alarm[CORES];

static void program_alarm(void) {
  const uint64_t *due = deadlines[get_core_num()];
  uint64_t next = UINT64_MAX;
  for (uint i = 0; i < DEADLINES; i++) {
    if (due[i] != 0 && due[i] < next) next = due[i];
  }
  uint alarm = core_alarm[get_core_num()];
  if (next == UINT64_MAX) hardware_alarm_cancel(alarm);
  else if (hardware_alarm_set_target(alarm, from_us_since_boot(next)))
    hardware_alarm_force_irq(alarm);
}

static void set_deadline(uint slot, uint64_t due_us, deadline_cb_t callback) {
  uint32_t irq = save_and_disable_interrupts();
  uint core = get_core_num();
  deadlines[core][slot] = due_us;
  deadline_callbacks[core][slot] = callback;
  program_alarm();
  restore_interrupts(irq);
}

static void on_alarm(uint alarm) {
  (void)alarm;
  uint core = get_core_num();
  uint64_t *due = deadlines[core];
  uint64_t now = time_us_64();
  for (uint i = 0; i < DEADLINES; i++) {
    if (due[i] == 0 || due[i] > now) continue;
    due[i] = 0;
    deadline_cb_t callback = deadline_callbacks[core][i];
    if (callback) callback(i);
  }
  program_alarm();
}

static void claim_core_alarm(void) {
  uint alarm = (uint)hardware_alarm_claim_unused(true);
  core_alarm[get_core_num()] = alarm;
  hardware_alarm_set_callback(alarm, on_alarm);
}

uint32_t panio_hal_now_ms(void) { return (uint32_t)(time_us_64() / 1000); }
uint32_t panio_hal_now_us(void) { return time_us_32(); }

void panio_hal_arm_alarm_ms(uint32_t target_ms) {
  uint64_t now_ms = time_us_64() / 1000;
  int32_t delay_ms = (int32_t)(target_ms - (uint32_t)now_ms);
  set_deadline(DEADLINE_EXECUTOR, delay_ms > 0 ? (now_ms + (uint32_t)delay_ms) * 1000 : 1, NULL);
}

/* WFI also wakes for interrupts that PRIMASK keeps pending. */
void panio_hal_sleep_until_irq(void) { __wfi(); }

/* ---- GPIO ---- */

/* One bit per pin, changed under atomic_lock. */
static uint32_t open_drain;
static uint32_t pwm_pins;

static bool is_gpio(uint8_t pin) { return pin < NUM_BANK0_GPIOS && pin < 32; }

#ifdef PANIO_BOARD_CYW43

/* The first use of the chip loads its firmware, which takes a few hundred milliseconds. */
static bool cyw43_ready;

bool panio_rp2_cyw43_init(void) {
  static bool attempted;
  if (!attempted) {
    attempted = true;
    cyw43_ready = cyw43_arch_init() == 0;
  }
  return cyw43_ready;
}

static bool wireless_pin(uint8_t pin) { return pin == WIRELESS_LED_PIN; }
static bool wireless_read(void) {
  return panio_rp2_cyw43_init() && cyw43_arch_gpio_get(CYW43_WL_GPIO_LED_PIN);
}
static void wireless_write(bool level) {
  if (panio_rp2_cyw43_init()) cyw43_arch_gpio_put(CYW43_WL_GPIO_LED_PIN, level);
}

#else

static bool wireless_pin(uint8_t pin) { return (void)pin, false; }
static bool wireless_read(void) { return false; }
static void wireless_write(bool level) { (void)level; }

#endif

/* Runs once the pin has left its PWM slice, which another pin may claim from here on. */
static void set_gpio_role(uint8_t pin, bool is_open_drain) {
  uint32_t bit = 1u << pin;
  uint32_t irq = atomic_lock();
  pwm_pins &= ~bit;
  open_drain = is_open_drain ? open_drain | bit : open_drain & ~bit;
  atomic_unlock(irq);
}

/* Outputs start low, open-drain pins start released. */
void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  if (wireless_pin(pin)) {
    if (mode == PANIO_GPIO_OUTPUT) wireless_write(false);
    return;
  }
  if (!is_gpio(pin)) return;
  gpio_init(pin);
  gpio_set_pulls(pin, pull == PANIO_GPIO_PULL_UP, pull == PANIO_GPIO_PULL_DOWN);
  if (mode == PANIO_GPIO_OUTPUT) gpio_set_dir(pin, GPIO_OUT);
  set_gpio_role(pin, mode == PANIO_GPIO_OPEN_DRAIN);
}

bool panio_hal_gpio_read(uint8_t pin) {
  if (wireless_pin(pin)) return wireless_read();
  return is_gpio(pin) && gpio_get(pin);
}

void panio_hal_gpio_write(uint8_t pin, bool level) {
  if (wireless_pin(pin)) wireless_write(level);
  else if (!is_gpio(pin)) return;
  else if (open_drain & (1u << pin)) gpio_set_dir(pin, level ? GPIO_IN : GPIO_OUT);
  else gpio_put(pin, level);
}

void panio_hal_gpio_toggle(uint8_t pin) {
  if (wireless_pin(pin)) wireless_write(!wireless_read());
  else if (!is_gpio(pin)) return;
  else if (open_drain & (1u << pin)) gpio_set_dir(pin, !gpio_is_dir_out(pin));
  else gpio_xor_mask(1u << pin);
}

static void push_edge(uint pin, bool level) {
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_GPIO_EDGE,
                                        .id = (uint8_t)pin,
                                        .arg0 = level,
                                        .arg1 = (uint16_t)panio_hal_now_us()});
}

static void on_gpio_irq(uint pin, uint32_t events) {
  uint32_t last = gpio_get(pin) ? GPIO_IRQ_EDGE_RISE : GPIO_IRQ_EDGE_FALL;
  /* Both edges can be latched by the time this runs; the current level tells which came last. */
  if (events & ~last & (GPIO_IRQ_EDGE_RISE | GPIO_IRQ_EDGE_FALL))
    push_edge(pin, last == GPIO_IRQ_EDGE_FALL);
  if (events & last) push_edge(pin, last == GPIO_IRQ_EDGE_RISE);
}

void panio_hal_gpio_watch_edge(uint8_t pin, panio_gpio_edge_t edge) {
  if (!is_gpio(pin)) return;
  uint32_t events = 0;
  if (edge == PANIO_GPIO_EDGE_RISE || edge == PANIO_GPIO_EDGE_BOTH) events |= GPIO_IRQ_EDGE_RISE;
  if (edge == PANIO_GPIO_EDGE_FALL || edge == PANIO_GPIO_EDGE_BOTH) events |= GPIO_IRQ_EDGE_FALL;
  gpio_set_irq_enabled(pin, GPIO_IRQ_EDGE_RISE | GPIO_IRQ_EDGE_FALL, false);
  gpio_set_irq_callback(on_gpio_irq);
  if (events != 0) gpio_set_irq_enabled(pin, events, true);
  irq_set_enabled(IO_IRQ_BANK0, true);
}

/* ---- PWM: the two channels of a slice share one frequency ---- */

typedef struct {
  uint16_t divider; /* 8.4 fixed point */
  uint16_t steps;
} pwm_timing_t;

static pwm_timing_t pwm_slices[NUM_PWM_SLICES];

static bool pwm_timing(uint32_t freq_hz, pwm_timing_t *timing) {
  uint64_t sixteenths = (uint64_t)clock_get_hz(clk_sys) * 16;
  uint64_t divider = (sixteenths + (uint64_t)freq_hz * 65535 - 1) / ((uint64_t)freq_hz * 65535);
  if (divider < 16) divider = 16;
  uint64_t steps = sixteenths / (divider * freq_hz);
  if (divider > 0xFFF || steps < 2) return false;
  timing->divider = (uint16_t)divider;
  timing->steps = (uint16_t)steps;
  return true;
}

/* Pins 16 apart are the same channel of the same slice, whose duty only one of them can set. */
static bool pwm_channel_taken(uint8_t pin) { return pwm_pins & (1u << (pin ^ 16)); }

static bool pwm_slice_shared(uint8_t pin) {
  for (uint8_t other = 0; other < 32; other++) {
    if (other == pin || (pwm_pins & (1u << other)) == 0) continue;
    if (pwm_gpio_to_slice_num(other) == pwm_gpio_to_slice_num(pin)) return true;
  }
  return false;
}

/* Needs atomic_lock: both cores can claim pins of one slice. */
static panio_err_t pwm_claim(uint8_t pin, pwm_timing_t timing) {
  if (pwm_channel_taken(pin)) return PANIO_ERR_BUSY;
  uint slice = pwm_gpio_to_slice_num(pin);
  if (!pwm_slice_shared(pin)) {
    pwm_config config = pwm_get_default_config();
    pwm_config_set_clkdiv_int_frac4(&config, timing.divider >> 4, timing.divider & 0xF);
    pwm_config_set_wrap(&config, (uint16_t)(timing.steps - 1));
    pwm_init(slice, &config, true);
    pwm_slices[slice] = timing;
  } else if (memcmp(&pwm_slices[slice], &timing, sizeof timing) != 0) {
    return PANIO_ERR_BUSY;
  }
  open_drain &= ~(1u << pin);
  pwm_pins |= 1u << pin;
  pwm_set_gpio_level(pin, 0);
  gpio_set_function(pin, GPIO_FUNC_PWM);
  return PANIO_OK;
}

panio_err_t panio_hal_pwm_configure(uint8_t pin, uint32_t freq_hz) {
  pwm_timing_t timing;
  if (!is_gpio(pin) || freq_hz == 0 || !pwm_timing(freq_hz, &timing)) return PANIO_ERR_INVALID;
  uint32_t irq = atomic_lock();
  panio_err_t err = pwm_claim(pin, timing);
  atomic_unlock(irq);
  return err;
}

/* A level of `steps` never matches the counter, which is 100% high. */
void panio_hal_pwm_set_duty_u16(uint8_t pin, uint16_t duty) {
  if (!is_gpio(pin) || (pwm_pins & (1u << pin)) == 0) return;
  uint32_t steps = pwm_slices[pwm_gpio_to_slice_num(pin)].steps;
  pwm_set_gpio_level(pin, (uint16_t)((duty * steps + 65535u) >> 16));
}

void panio_hal_pwm_stop(uint8_t pin) {
  if (!is_gpio(pin) || (pwm_pins & (1u << pin)) == 0) return;
  panio_hal_gpio_configure(pin, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
}

/* ---- ADC ---- */

static operation_t adc_op;
static uint16_t *adc_out;

static void on_adc_irq(void) {
  if (adc_op.owner == 0 || adc_fifo_is_empty()) return;
  uint16_t raw = adc_fifo_get() & 0xFFF;
  irq_set_enabled(ADC_IRQ_FIFO, false);
  *adc_out = (uint16_t)(raw << 4 | raw >> 8);
  complete(&adc_op, PANIO_OK);
}

static void adc_setup(void) {
  static bool ready;
  if (ready) return;
  ready = true;
  adc_init();
  adc_fifo_setup(true, false, 1, false, false);
  adc_irq_set_enabled(true);
  irq_set_exclusive_handler(ADC_IRQ_FIFO, on_adc_irq);
}

panio_err_t panio_hal_adc_read_async(uint8_t pin, uint8_t task_id, uint16_t *out_value) {
  if (pin < ADC_BASE_PIN || pin >= ADC_BASE_PIN + NUM_ADC_CHANNELS - 1) return PANIO_ERR_INVALID;
  if (adc_op.owner != 0) return PANIO_ERR_BUSY;
  adc_setup();
  adc_gpio_init(pin);
  adc_select_input(pin - ADC_BASE_PIN);
  adc_out = out_value;
  begin(&adc_op, task_id, NULL);
  irq_set_enabled(ADC_IRQ_FIFO, true);
  hw_set_bits(&adc_hw->cs, ADC_CS_START_ONCE_BITS);
  return PANIO_OK;
}

/* ---- I2C: the interrupt handler keeps the 16-entry command FIFO filled ---- */

typedef struct {
  operation_t op;
  const uint8_t *tx;
  uint8_t *rx;
  uint32_t tx_len;
  uint32_t total; /* commands: one per byte written or read */
  uint32_t queued;
  uint32_t received;
  uint32_t freq_hz; /* 0 = not configured */
  panio_err_t err;
} i2c_transfer_t;

static i2c_transfer_t i2c_transfers[BUSES];

static void i2c_finish(uint bus, panio_err_t err) {
  i2c_get_hw(i2c_get_instance(bus))->intr_mask = 0;
  set_deadline(DEADLINE_I2C0 + bus, 0, NULL);
  complete(&i2c_transfers[bus].op, err);
}

static void i2c_timed_out(uint slot) {
  uint bus = slot - DEADLINE_I2C0;
  if (i2c_transfers[bus].op.owner == 0) return;
  i2c_init(i2c_get_instance(bus), i2c_transfers[bus].freq_hz);
  i2c_finish(bus, PANIO_ERR_TIMEOUT);
}

static void i2c_receive(i2c_transfer_t *transfer, i2c_hw_t *hw) {
  while (hw->rxflr > 0) transfer->rx[transfer->received++] = (uint8_t)hw->data_cmd;
}

static uint32_t i2c_command(const i2c_transfer_t *transfer) {
  uint32_t index = transfer->queued;
  uint32_t stop = index + 1 == transfer->total ? I2C_IC_DATA_CMD_STOP_BITS : 0;
  if (index < transfer->tx_len) return transfer->tx[index] | stop;
  bool turnaround = index == transfer->tx_len && index > 0;
  return I2C_IC_DATA_CMD_CMD_BITS | stop | (turnaround ? I2C_IC_DATA_CMD_RESTART_BITS : 0);
}

/* Reads in flight are limited to what the receive FIFO can hold. */
static bool i2c_can_queue(const i2c_transfer_t *transfer) {
  if (transfer->queued == transfer->total) return false;
  if (transfer->queued < transfer->tx_len) return true;
  return transfer->queued - transfer->tx_len - transfer->received < I2C_FIFO;
}

static void i2c_feed(i2c_transfer_t *transfer, i2c_hw_t *hw) {
  while (i2c_can_queue(transfer) && hw->txflr < I2C_FIFO) {
    hw->data_cmd = i2c_command(transfer);
    transfer->queued++;
  }
  if (i2c_can_queue(transfer)) hw_set_bits(&hw->intr_mask, I2C_IC_INTR_MASK_M_TX_EMPTY_BITS);
  else hw_clear_bits(&hw->intr_mask, I2C_IC_INTR_MASK_M_TX_EMPTY_BITS);
}

static panio_err_t i2c_abort_reason(uint32_t source) {
  if (source & I2C_IC_TX_ABRT_SOURCE_ARB_LOST_BITS) return PANIO_ERR_ARB;
  uint32_t nack =
      I2C_IC_TX_ABRT_SOURCE_ABRT_7B_ADDR_NOACK_BITS | I2C_IC_TX_ABRT_SOURCE_ABRT_TXDATA_NOACK_BITS;
  return source & nack ? PANIO_ERR_NACK : PANIO_ERR_BUS;
}

static void i2c_service(uint bus) {
  i2c_transfer_t *transfer = &i2c_transfers[bus];
  i2c_hw_t *hw = i2c_get_hw(i2c_get_instance(bus));
  uint32_t status = hw->intr_stat;
  if (transfer->op.owner == 0) return;
  i2c_receive(transfer, hw);
  if (status & I2C_IC_INTR_STAT_R_TX_ABRT_BITS) {
    transfer->err = i2c_abort_reason(hw->tx_abrt_source);
    transfer->queued = transfer->total;
    (void)hw->clr_tx_abrt;
    /* After losing arbitration this master sends no stop condition to wait for. */
    if (transfer->err == PANIO_ERR_ARB) {
      i2c_finish(bus, PANIO_ERR_ARB);
      return;
    }
  }
  i2c_feed(transfer, hw);
  if (status & I2C_IC_INTR_STAT_R_STOP_DET_BITS) {
    (void)hw->clr_stop_det;
    i2c_receive(transfer, hw);
    i2c_finish(bus, transfer->err);
  }
}

static void on_i2c0_irq(void) { i2c_service(0); }
static void on_i2c1_irq(void) { i2c_service(1); }

static bool i2c_pin_ok(uint bus, uint8_t pin, uint role) {
  return is_gpio(pin) && ((pin >> 1) & 1u) == bus && (pin & 1u) == role;
}

panio_err_t panio_hal_i2c_configure(uint8_t bus, uint8_t sda, uint8_t scl, uint32_t freq_hz) {
  if (bus >= BUSES || !i2c_pin_ok(bus, sda, 0) || !i2c_pin_ok(bus, scl, 1))
    return PANIO_ERR_INVALID;
  if (freq_hz < MIN_BUS_HZ) return PANIO_ERR_INVALID;
  if (i2c_transfers[bus].op.owner != 0) return PANIO_ERR_BUSY;
  uint32_t rate = freq_hz < 1000000 ? freq_hz : 1000000;
  i2c_init(i2c_get_instance(bus), rate);
  i2c_get_hw(i2c_get_instance(bus))->intr_mask = 0;
  uint8_t pins[] = {sda, scl};
  for (uint i = 0; i < 2; i++) {
    panio_hal_gpio_configure(pins[i], PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
    gpio_set_function(pins[i], GPIO_FUNC_I2C);
  }
  irq_set_exclusive_handler(I2C0_IRQ + bus, bus == 0 ? on_i2c0_irq : on_i2c1_irq);
  i2c_transfers[bus].freq_hz = rate;
  return PANIO_OK;
}

panio_err_t panio_hal_i2c_write_read_async(uint8_t bus, uint8_t addr, const uint8_t *tx,
                                           uint16_t tx_len, uint8_t *rx, uint16_t rx_len,
                                           uint8_t task_id, panio_err_t *out_err) {
  if (bus >= BUSES || addr > 0x7F || tx_len + rx_len == 0) return PANIO_ERR_INVALID;
  i2c_transfer_t *transfer = &i2c_transfers[bus];
  if (transfer->freq_hz == 0) return PANIO_ERR_INVALID;
  if (transfer->op.owner != 0) return PANIO_ERR_BUSY;
  i2c_hw_t *hw = i2c_get_hw(i2c_get_instance(bus));
  transfer->tx = tx;
  transfer->rx = rx;
  transfer->tx_len = tx_len;
  transfer->total = (uint32_t)tx_len + rx_len;
  transfer->queued = 0;
  transfer->received = 0;
  transfer->err = PANIO_OK;
  begin(&transfer->op, task_id, out_err);

  uint64_t bus_time_us = (transfer->total + 2) * UINT64_C(9000000) / transfer->freq_hz;
  uint64_t deadline = time_us_64() + 2 * bus_time_us + I2C_TIMEOUT_MARGIN_US;
  set_deadline(DEADLINE_I2C0 + bus, deadline, i2c_timed_out);
  hw->enable = 0;
  hw->tar = addr;
  hw->enable = 1;
  (void)hw->clr_intr;
  irq_set_enabled(I2C0_IRQ + bus, true);
  uint32_t irq = save_and_disable_interrupts();
  hw->intr_mask = I2C_IC_INTR_MASK_M_RX_FULL_BITS | I2C_IC_INTR_MASK_M_TX_ABRT_BITS |
                  I2C_IC_INTR_MASK_M_STOP_DET_BITS;
  i2c_feed(transfer, hw);
  restore_interrupts(irq);
  return PANIO_OK;
}

panio_err_t panio_hal_i2c_write_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t tx_len,
                                      uint8_t task_id, panio_err_t *out_err) {
  return panio_hal_i2c_write_read_async(bus, addr, tx, tx_len, NULL, 0, task_id, out_err);
}

panio_err_t panio_hal_i2c_read_async(uint8_t bus, uint8_t addr, uint8_t *rx, uint16_t rx_len,
                                     uint8_t task_id, panio_err_t *out_err) {
  return panio_hal_i2c_write_read_async(bus, addr, NULL, 0, rx, rx_len, task_id, out_err);
}

/* ---- Shared PIO and DMA resources ---- */

bool panio_rp2_pio_claim(const pio_program_t *prog, PIO *out_pio, uint *out_sm, uint *out_offset) {
  return pio_claim_free_sm_and_add_program(prog, out_pio, out_sm, out_offset);
}

void panio_rp2_pio_release(const pio_program_t *prog, PIO pio, uint sm, uint offset) {
  pio_sm_set_enabled(pio, sm, false);
  pio_remove_program_and_unclaim_sm(prog, pio, sm, offset);
}

typedef struct {
  panio_rp2_dma_cb_t callback;
  void *ctx;
} dma_handler_t;

static dma_handler_t dma_handlers[NUM_DMA_CHANNELS];

static void on_dma_irq(void) {
  uint core = get_core_num();
  for (uint8_t ch = 0; ch < NUM_DMA_CHANNELS; ch++) {
    if (!dma_irqn_get_channel_status(core, ch)) continue;
    dma_handler_t handler = dma_handlers[ch];
    if (!handler.callback) continue;
    dma_irqn_acknowledge_channel(core, ch);
    handler.callback(ch, handler.ctx);
  }
}

static void dma_setup(void) {
  static bool ready;
  uint32_t irq = hw_claim_lock();
  if (!ready) {
    irq_add_shared_handler(DMA_IRQ_0, on_dma_irq, PICO_SHARED_IRQ_HANDLER_DEFAULT_ORDER_PRIORITY);
    irq_add_shared_handler(DMA_IRQ_1, on_dma_irq, PICO_SHARED_IRQ_HANDLER_DEFAULT_ORDER_PRIORITY);
    ready = true;
  }
  hw_claim_unlock(irq);
}

/* DMA_IRQ_n belongs to core n. */
static void dma_notify_this_core(uint channel) {
  uint core = get_core_num();
  dma_irqn_set_channel_enabled(core ^ 1u, channel, false);
  dma_irqn_acknowledge_channel(core, channel);
  dma_irqn_set_channel_enabled(core, channel, true);
  irq_set_enabled(DMA_IRQ_0 + core, true);
}

int panio_rp2_dma_claim(panio_rp2_dma_cb_t cb, void *ctx) {
  int ch = dma_claim_unused_channel(false);
  if (ch < 0) return ch;
  dma_channel_cleanup(ch);
  if (cb) {
    dma_setup();
    dma_handlers[ch] = (dma_handler_t){cb, ctx};
    __dmb();
    dma_notify_this_core(ch);
  }
  return ch;
}

void panio_rp2_dma_release(int ch) {
  if ((uint)ch >= NUM_DMA_CHANNELS) return;
  dma_channel_cleanup(ch);
  dma_handlers[ch] = (dma_handler_t){0};
  dma_channel_unclaim(ch);
}

/* ---- SPI: a receive channel always runs, because its last byte marks the end of the clock ---- */

typedef struct {
  operation_t op;
  uint tx_channel;
  uint rx_channel;
  uint8_t cs;
  bool claimed;
} spi_transfer_t;

static spi_transfer_t spi_transfers[BUSES];

static void spi_finish(uint8_t ch, void *ctx) {
  spi_transfer_t *transfer = ctx;
  dma_irqn_set_channel_enabled(get_core_num(), ch, false);
  panio_hal_gpio_write(transfer->cs, true);
  complete(&transfer->op, PANIO_OK);
}

static bool spi_claim(spi_transfer_t *transfer) {
  if (transfer->claimed) return true;
  int tx = panio_rp2_dma_claim(NULL, NULL);
  if (tx < 0) return false;
  int rx = panio_rp2_dma_claim(spi_finish, transfer);
  if (rx < 0) {
    panio_rp2_dma_release(tx);
    return false;
  }
  transfer->tx_channel = (uint)tx;
  transfer->rx_channel = (uint)rx;
  transfer->claimed = true;
  return true;
}

static bool spi_pin_ok(uint bus, uint8_t pin, uint role) {
  return is_gpio(pin) && ((pin >> 3) & 1u) == bus && (pin & 3u) == role;
}

static bool spi_config_ok(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck, uint32_t freq_hz,
                          uint8_t mode) {
  if (bus >= BUSES || mode > 3 || freq_hz < MIN_BUS_HZ) return false;
  if (!spi_pin_ok(bus, mosi, 3) || !spi_pin_ok(bus, sck, 2)) return false;
  return miso == PANIO_PIN_NONE || spi_pin_ok(bus, miso, 0);
}

/* gpio_init clears the output latch. A rising CS edge can latch unrelated bus traffic. */
static void spi_configure_cs(uint8_t cs) {
  if (cs == PANIO_PIN_NONE) return;
  gpio_put(cs, true);
  gpio_set_dir(cs, GPIO_OUT);
  gpio_set_function(cs, GPIO_FUNC_SIO);
  gpio_set_pulls(cs, false, false);
  set_gpio_role(cs, false);
}

/* The clock is the fastest supported one that does not exceed freq_hz. */
panio_err_t panio_hal_spi_configure(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck,
                                    uint8_t cs, uint32_t freq_hz, uint8_t mode) {
  if (!spi_config_ok(bus, mosi, miso, sck, freq_hz, mode)) return PANIO_ERR_INVALID;
  if (cs != PANIO_PIN_NONE && !is_gpio(cs)) return PANIO_ERR_INVALID;
  spi_transfer_t *transfer = &spi_transfers[bus];
  if (transfer->op.owner != 0 || !spi_claim(transfer)) return PANIO_ERR_BUSY;
  spi_inst_t *spi = SPI_INSTANCE(bus);
  spi_init(spi, freq_hz);
  spi_set_format(spi, 8, mode >> 1 ? SPI_CPOL_1 : SPI_CPOL_0, mode & 1 ? SPI_CPHA_1 : SPI_CPHA_0,
                 SPI_MSB_FIRST);
  uint8_t pins[] = {mosi, sck, miso};
  for (uint i = 0; i < 3; i++) {
    if (pins[i] == PANIO_PIN_NONE) continue;
    panio_hal_gpio_configure(pins[i], PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
    gpio_set_function(pins[i], GPIO_FUNC_SPI);
  }
  spi_configure_cs(cs);
  transfer->cs = cs;
  return PANIO_OK;
}

panio_err_t panio_hal_spi_transfer_async(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                         uint8_t task_id, panio_err_t *out_err) {
  static uint8_t discarded;
  if (bus >= BUSES || !spi_transfers[bus].claimed || len == 0) return PANIO_ERR_INVALID;
  spi_transfer_t *transfer = &spi_transfers[bus];
  if (transfer->op.owner != 0) return PANIO_ERR_BUSY;
  begin(&transfer->op, task_id, out_err);
  spi_inst_t *spi = SPI_INSTANCE(bus);

  dma_channel_config receive = dma_channel_get_default_config(transfer->rx_channel);
  channel_config_set_transfer_data_size(&receive, DMA_SIZE_8);
  channel_config_set_dreq(&receive, spi_get_dreq(spi, false));
  channel_config_set_read_increment(&receive, false);
  channel_config_set_write_increment(&receive, rx != NULL);
  dma_channel_configure(transfer->rx_channel, &receive, rx != NULL ? rx : &discarded,
                        &spi_get_hw(spi)->dr, len, false);

  dma_channel_config send = dma_channel_get_default_config(transfer->tx_channel);
  channel_config_set_transfer_data_size(&send, DMA_SIZE_8);
  channel_config_set_dreq(&send, spi_get_dreq(spi, true));
  dma_channel_configure(transfer->tx_channel, &send, &spi_get_hw(spi)->dr, tx, len, false);

  dma_notify_this_core(transfer->rx_channel);
  panio_hal_gpio_write(transfer->cs, false);
  dma_start_channel_mask(1u << transfer->tx_channel | 1u << transfer->rx_channel);
  return PANIO_OK;
}

panio_err_t panio_hal_spi_write_async(uint8_t bus, const uint8_t *tx, size_t len, uint8_t task_id,
                                      panio_err_t *out_err) {
  return panio_hal_spi_transfer_async(bus, tx, NULL, len, task_id, out_err);
}

/* ---- NeoPixel: PIO shifts out 24 or 32 bit pixels, DMA feeds it in encoded chunks ---- */

/* 16 cycles per bit at 12.8 MHz: high for 4 (312 ns) is a 0, high for 9 (703 ns) is a 1. */
static const uint16_t ws2812_instructions[] = {
    0x6621, /* out x, 1        side 0 [6] */
    0x1323, /* jmp !x, 3       side 1 [3] */
    0x1400, /* jmp 0           side 1 [4] */
    0xa442, /* nop             side 0 [4] */
};
static const pio_program_t ws2812_program = {
    .instructions = ws2812_instructions, .length = 4, .origin = -1};

static struct {
  operation_t op;
  const uint8_t *pixel;
  uint16_t left; /* bytes */
  uint8_t stride;
  bool green_first;
  bool claimed;
  PIO pio;
  uint sm;
  uint offset;
  uint channel;
  uint32_t words[NEOPIXEL_CHUNK];
} neopixel;

static void neopixel_send_chunk(void);
static void neopixel_latched(uint slot);

static void neopixel_dma_done(uint8_t ch, void *ctx) {
  (void)ch, (void)ctx;
  neopixel_send_chunk();
}

static bool neopixel_claim(void) {
  if (neopixel.claimed) return true;
  if (!panio_rp2_pio_claim(&ws2812_program, &neopixel.pio, &neopixel.sm, &neopixel.offset))
    return false;
  int ch = panio_rp2_dma_claim(neopixel_dma_done, NULL);
  if (ch < 0) {
    panio_rp2_pio_release(&ws2812_program, neopixel.pio, neopixel.sm, neopixel.offset);
    return false;
  }
  neopixel.channel = (uint)ch;
  neopixel.claimed = true;
  return true;
}

static void neopixel_attach(uint8_t pin) {
  panio_hal_gpio_configure(pin, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  pio_sm_config config = pio_get_default_sm_config();
  sm_config_set_wrap(&config, neopixel.offset, neopixel.offset + 3);
  sm_config_set_sideset(&config, 1, false, false);
  sm_config_set_sideset_pins(&config, pin);
  sm_config_set_out_shift(&config, false, true, neopixel.stride * 8);
  sm_config_set_fifo_join(&config, PIO_FIFO_JOIN_TX);
  float divider = (float)clock_get_hz(clk_sys) / (NEOPIXEL_BIT_HZ * NEOPIXEL_BIT_CYCLES);
  sm_config_set_clkdiv(&config, divider);
  pio_sm_set_consecutive_pindirs(neopixel.pio, neopixel.sm, pin, 1, true);
  pio_gpio_init(neopixel.pio, pin);
  pio_sm_init(neopixel.pio, neopixel.sm, neopixel.offset, &config);
  pio_sm_set_enabled(neopixel.pio, neopixel.sm, true);
}

static uint32_t neopixel_encode(const uint8_t *pixel) {
  uint32_t first = pixel[neopixel.green_first ? 1 : 0];
  uint32_t second = pixel[neopixel.green_first ? 0 : 1];
  uint32_t white = neopixel.stride == 4 ? pixel[3] : 0;
  return first << 24 | second << 16 | (uint32_t)pixel[2] << 8 | white;
}

/* The joined FIFO still holds 8 pixels (240 us) when the DMA finishes, so chunks follow gaplessly.
 */
static void neopixel_send_chunk(void) {
  uint count = 0;
  for (; count < NEOPIXEL_CHUNK && neopixel.left > 0; count++) {
    neopixel.words[count] = neopixel_encode(neopixel.pixel);
    neopixel.pixel += neopixel.stride;
    neopixel.left = (uint16_t)(neopixel.left - neopixel.stride);
  }
  if (count == 0) {
    uint32_t queued_us = 9 * neopixel.stride * 8 * 1000000 / NEOPIXEL_BIT_HZ;
    set_deadline(DEADLINE_NEOPIXEL, time_us_64() + queued_us + NEOPIXEL_LATCH_US, neopixel_latched);
    return;
  }
  dma_channel_config config = dma_channel_get_default_config(neopixel.channel);
  channel_config_set_dreq(&config, pio_get_dreq(neopixel.pio, neopixel.sm, true));
  dma_channel_configure(neopixel.channel, &config, &neopixel.pio->txf[neopixel.sm], neopixel.words,
                        count, true);
}

static void neopixel_latched(uint slot) {
  (void)slot;
  dma_irqn_set_channel_enabled(get_core_num(), neopixel.channel, false);
  complete(&neopixel.op, PANIO_OK);
}

panio_err_t panio_hal_neopixel_write_async(uint8_t pin, const uint8_t *buf, uint16_t len,
                                           panio_neopixel_order_t order, uint8_t task_id) {
  uint8_t stride = order >= PANIO_NEOPIXEL_GRBW ? 4 : 3;
  if (!is_gpio(pin) || order > PANIO_NEOPIXEL_RGBW || len % stride != 0) return PANIO_ERR_INVALID;
  if (neopixel.op.owner != 0 || !neopixel_claim()) return PANIO_ERR_BUSY;
  begin(&neopixel.op, task_id, NULL);
  neopixel.pixel = buf;
  neopixel.left = len;
  neopixel.stride = stride;
  neopixel.green_first = order == PANIO_NEOPIXEL_GRB || order == PANIO_NEOPIXEL_GRBW;
  neopixel_attach(pin);
  dma_notify_this_core(neopixel.channel);
  neopixel_send_chunk();
  return PANIO_OK;
}

/* ---- UART ---- */

typedef struct {
  operation_t tx_op;
  const uint8_t *tx;
  uint16_t tx_left;
  operation_t rx_op;
  uint8_t *rx;
  uint16_t rx_cap;
  uint16_t *rx_len;
  panio_err_t rx_err; /* reported by the next read to complete */
  uint8_t ring[UART_RING];
  uint8_t head; /* free-running */
  uint8_t tail;
  bool configured;
} uart_port_t;

_Static_assert(UART_RING <= 128, "ring positions are free-running uint8_t");

static uart_port_t uart_ports[BUSES];

static void uart_finish_read(uart_port_t *port) {
  uint16_t len = 0;
  for (; len < port->rx_cap && port->tail != port->head; len++) {
    port->rx[len] = port->ring[port->tail++ % UART_RING];
  }
  *port->rx_len = len;
  panio_err_t err = port->rx_err;
  port->rx_err = PANIO_OK;
  complete(&port->rx_op, err);
}

static void uart_receive(uart_port_t *port, uint32_t data) {
  if (data & UART_UARTDR_OE_BITS) port->rx_err = PANIO_ERR_OVERRUN;
  if (data & (UART_UARTDR_FE_BITS | UART_UARTDR_BE_BITS)) {
    port->rx_err = PANIO_ERR_FRAMING;
  } else if ((uint8_t)(port->head - port->tail) == UART_RING) {
    port->rx_err = PANIO_ERR_OVERRUN;
  } else {
    port->ring[port->head++ % UART_RING] = (uint8_t)data;
  }
}

static void uart_transmit(uart_port_t *port, uart_hw_t *hw) {
  if (port->tx_op.owner == 0) return;
  while (port->tx_left > 0 && !(hw->fr & UART_UARTFR_TXFF_BITS)) {
    hw->dr = *port->tx++;
    port->tx_left--;
  }
  if (port->tx_left > 0) {
    hw_set_bits(&hw->imsc, UART_UARTIMSC_TXIM_BITS);
    return;
  }
  hw_clear_bits(&hw->imsc, UART_UARTIMSC_TXIM_BITS);
  complete(&port->tx_op, PANIO_OK);
}

static void uart_service(uint bus) {
  uart_port_t *port = &uart_ports[bus];
  uart_hw_t *hw = uart_get_hw(uart_get_instance(bus));
  while (!(hw->fr & UART_UARTFR_RXFE_BITS)) uart_receive(port, hw->dr);
  uart_transmit(port, hw);
  bool readable = port->head != port->tail || port->rx_err != PANIO_OK;
  if (port->rx_op.owner != 0 && readable) uart_finish_read(port);
}

static void on_uart0_irq(void) { uart_service(0); }
static void on_uart1_irq(void) { uart_service(1); }

static bool uart_pin_ok(uint bus, uint8_t pin, uint role) {
  bool auxiliary = pin & 2;
#if PICO_RP2040
  if (auxiliary) return false;
#else
  (void)auxiliary;
#endif
  return is_gpio(pin) && (((pin + 4u) >> 3) & 1u) == bus && (pin & 1u) == role;
}

panio_err_t panio_hal_uart_configure(uint8_t bus, uint8_t tx, uint8_t rx, uint32_t baud) {
  if (bus >= BUSES || !uart_pin_ok(bus, tx, 0) || !uart_pin_ok(bus, rx, 1))
    return PANIO_ERR_INVALID;
  if (baud < 300 || baud > clock_get_hz(clk_peri) / 16) return PANIO_ERR_INVALID;
  uart_port_t *port = &uart_ports[bus];
  if (port->tx_op.owner != 0 || port->rx_op.owner != 0) return PANIO_ERR_BUSY;
  uart_inst_t *uart = uart_get_instance(bus);
  panio_hal_gpio_configure(tx, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_configure(rx, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  gpio_set_function(tx, UART_FUNCSEL_NUM(uart, tx));
  gpio_set_function(rx, UART_FUNCSEL_NUM(uart, rx));
  uart_init(uart, baud);
  uart_set_irqs_enabled(uart, true, false);
  irq_set_exclusive_handler(UART0_IRQ + bus * (UART1_IRQ - UART0_IRQ),
                            bus == 0 ? on_uart0_irq : on_uart1_irq);
  port->configured = true;
  return PANIO_OK;
}

/* Enables the interrupt on the calling core and handles what is already pending. */
static void uart_start(uint bus) {
  uint32_t irq = save_and_disable_interrupts();
  irq_set_enabled(UART0_IRQ + bus * (UART1_IRQ - UART0_IRQ), true);
  uart_service(bus);
  restore_interrupts(irq);
}

panio_err_t panio_hal_uart_write_async(uint8_t bus, const uint8_t *tx, uint16_t tx_len,
                                       uint8_t task_id, panio_err_t *out_err) {
  if (bus >= BUSES || !uart_ports[bus].configured || tx_len == 0) return PANIO_ERR_INVALID;
  uart_port_t *port = &uart_ports[bus];
  if (port->tx_op.owner != 0) return PANIO_ERR_BUSY;
  port->tx = tx;
  port->tx_left = tx_len;
  begin(&port->tx_op, task_id, out_err);
  uart_start(bus);
  return PANIO_OK;
}

panio_err_t panio_hal_uart_read_async(uint8_t bus, uint8_t *rx, uint16_t cap, uint16_t *out_len,
                                      uint8_t task_id, panio_err_t *out_err) {
  if (bus >= BUSES || !uart_ports[bus].configured || cap == 0) return PANIO_ERR_INVALID;
  uart_port_t *port = &uart_ports[bus];
  if (port->rx_op.owner != 0) return PANIO_ERR_BUSY;
  port->rx = rx;
  port->rx_cap = cap;
  port->rx_len = out_len;
  begin(&port->rx_op, task_id, out_err);
  uart_start(bus);
  return PANIO_OK;
}

/* ---- Log: the USB serial port, which also provides the 1200-baud reset into BOOTSEL ---- */

/* One line per message. */
void panio_hal_uart_log(const char *msg) {
  stdio_usb.out_chars(msg, (int)strlen(msg));
  stdio_usb.out_chars("\n", 1);
}

/* The SDK's background interrupt feeds the USB controller, so IRQs stay enabled. */
static void log_flush(void) {
  if (stdio_usb.out_flush) stdio_usb.out_flush();
  if (!stdio_usb_connected()) return;
  uint64_t give_up = time_us_64() + LOG_FLUSH_US;
  while (tud_cdc_write_available() != CFG_TUD_CDC_TX_BUFSIZE && time_us_64() < give_up) {
    tight_loop_contents();
  }
  busy_wait_us(LOG_LAST_PACKET_US);
}

/* ---- Lifecycle & dual-core ---- */

#define SLEEP_MARKER 0x50414e00u
#define SLEEP_REQUEST 0xffu /* in place of a wake reason: sleep, then report one */

static _Noreturn void reboot(uint32_t reason) {
  watchdog_hw->scratch[0] = SLEEP_MARKER | reason;
  watchdog_reboot(0, 0, 0);
  for (;;) __wfi();
}

_Noreturn void panio_hal_reset(void) {
  log_flush();
  reboot(PANIO_WAKE_RESET);
}

static panio_wake_reason_t reset_reason(void) {
  uint32_t marker = watchdog_hw->scratch[0];
  watchdog_hw->scratch[0] = 0;
  if (watchdog_caused_reboot()) {
    if (watchdog_hw->reason & WATCHDOG_REASON_TIMER_BITS) return PANIO_WAKE_WATCHDOG;
    if (marker == (SLEEP_MARKER | PANIO_WAKE_TIMER)) return PANIO_WAKE_TIMER;
    if (marker == (SLEEP_MARKER | PANIO_WAKE_PIN)) return PANIO_WAKE_PIN;
    return PANIO_WAKE_RESET;
  }
#if PICO_RP2040
  if (vreg_and_chip_reset_hw->chip_reset & VREG_AND_CHIP_RESET_CHIP_RESET_HAD_POR_BITS)
    return PANIO_WAKE_POWER_ON;
#else
  uint32_t reset = powman_hw->chip_reset;
  if (reset & POWMAN_CHIP_RESET_HAD_BOR_BITS) return PANIO_WAKE_BROWNOUT;
  if (reset & POWMAN_CHIP_RESET_HAD_POR_BITS) return PANIO_WAKE_POWER_ON;
#endif
  return PANIO_WAKE_RESET;
}

panio_wake_reason_t panio_hal_wake_reason(void) {
  static int reason = -1;
  uint32_t irq = hw_claim_lock();
  if (reason < 0) reason = reset_reason();
  hw_claim_unlock(irq);
  return (panio_wake_reason_t)reason;
}

static void flush_output(void) {
  log_flush();
  for (uint bus = 0; bus < BUSES; bus++) {
    if (!uart_ports[bus].configured) continue;
    while (uart_ports[bus].tx_op.owner) tight_loop_contents();
    uart_tx_wait_blocking(uart_get_instance(bus));
    uart_deinit(uart_get_instance(bus));
  }
}

/* USB starts on core 0, the radio on the first core that uses it, if only for the LED. Each can
 * only shut down where it started. */
static bool owns_drivers(void) {
#ifdef PANIO_BOARD_CYW43
  if (cyw43_ready && async_context_core_num(cyw43_arch_async_context()) != 0) return false;
#endif
  return get_core_num() == 0;
}

/* The shutdown needs the radio lock and the spin locks, so core 1 must not end holding one. */
static void stop_core1(void) {
#ifdef PANIO_BOARD_CYW43
  if (cyw43_ready) cyw43_thread_enter();
#endif
  multicore_reset_core1();
  spin_locks_reset();
#ifdef PANIO_BOARD_CYW43
  if (cyw43_ready) cyw43_thread_exit();
#endif
}

static void stop_drivers(void) {
#ifdef PANIO_BOARD_CYW43
  if (cyw43_ready) cyw43_arch_deinit();
#endif
  stdio_usb_deinit();
}

static void dormant_clocks(void) {
  clock_configure_undivided(clk_ref, CLOCKS_CLK_REF_CTRL_SRC_VALUE_XOSC_CLKSRC, 0, XOSC_HZ);
  clock_configure_undivided(clk_sys, CLOCKS_CLK_SYS_CTRL_SRC_VALUE_CLK_REF, 0, XOSC_HZ);
  clock_stop(clk_usb);
  clock_stop(clk_adc);
  clock_stop(clk_peri);
#if PICO_RP2040
  clock_stop(clk_rtc);
#else
  clock_stop(clk_hstx);
#endif
  pll_deinit(pll_sys);
  pll_deinit(pll_usb);
}

#if PICO_RP2040
static void wake_on_level(uint pin, uint32_t events) {
  (void)pin;
  if (events & (GPIO_IRQ_LEVEL_HIGH | GPIO_IRQ_LEVEL_LOW)) reboot(PANIO_WAKE_PIN);
}

/* Dormant stops XOSC, so a timed RP2040 sleep without an external RTC clock uses WFE. */
static _Noreturn void timed_sleep(uint32_t ms, uint8_t pin, uint32_t level) {
  if (pin != PANIO_PIN_NONE) gpio_set_irq_enabled_with_callback(pin, level, true, wake_on_level);
  sleep_ms(ms);
  reboot(PANIO_WAKE_TIMER);
}
#else
static bool alarm_fired(void) { return powman_hw->timer & POWMAN_TIMER_ALARM_BITS; }

/* Keep POWMAN on LPOSC while the switched core runs from the stoppable ring oscillator. */
static _Noreturn void timed_sleep(uint32_t ms, uint8_t pin, uint32_t level) {
  powman_timer_set_1khz_tick_source_lposc();
  powman_timer_start();
  while (!(powman_hw->timer & POWMAN_TIMER_USING_LPOSC_BITS)) tight_loop_contents();
  uint32_t rosc_hz = rosc_measure_freq_khz() * 1000;
  clock_configure_undivided(clk_ref, CLOCKS_CLK_REF_CTRL_SRC_VALUE_LPOSC_CLKSRC, 0, 32000);
  clock_configure_undivided(clk_sys, CLOCKS_CLK_SYS_CTRL_SRC_VALUE_CLKSRC_CLK_SYS_AUX,
                            CLOCKS_CLK_SYS_CTRL_AUXSRC_VALUE_ROSC_CLKSRC, rosc_hz);
  xosc_disable();
  if (pin != PANIO_PIN_NONE) gpio_set_dormant_irq_enabled(pin, level, true);
  powman_enable_alarm_wakeup_at_ms(powman_timer_get_ms() + ms);
  /* An alarm this close could fire before the oscillator stops, and then not wake it. */
  if (ms > SHORT_ALARM_MS) {
    rosc_set_dormant();
  } else {
    while (!alarm_fired()) {
      if (pin != PANIO_PIN_NONE && gpio_get(pin) == (level == GPIO_IRQ_LEVEL_HIGH)) break;
      tight_loop_contents();
    }
  }
  bool timer = alarm_fired();
  powman_disable_alarm_wakeup();
  xosc_init();
  reboot(timer ? PANIO_WAKE_TIMER : PANIO_WAKE_PIN);
}
#endif

static _Noreturn void sleep_now(const panio_sleep_cfg_t *cfg) {
  uint8_t pin = cfg->wake_pin;
  uint32_t level = cfg->wake_level == PANIO_WAKE_LEVEL_HIGH ? GPIO_IRQ_LEVEL_HIGH : GPIO_IRQ_LEVEL_LOW;
  if (pin != PANIO_PIN_NONE) {
    if (!is_gpio(pin)) reboot(PANIO_WAKE_RESET);
    gpio_init(pin);
  }
#if PICO_RP2040
  if (cfg->timer_ms) timed_sleep(cfg->timer_ms, pin, level);
#endif
  save_and_disable_interrupts();
  dormant_clocks();
#if PICO_RP2350
  if (cfg->timer_ms) timed_sleep(cfg->timer_ms, pin, level);
#endif
  if (pin != PANIO_PIN_NONE) gpio_set_dormant_irq_enabled(pin, level, true);
  rosc_disable();
  xosc_dormant();
  rosc_restart();
  reboot(PANIO_WAKE_PIN);
}

static void resume_sleep(void) {
  uint32_t wake = watchdog_hw->scratch[2];
  panio_sleep_cfg_t cfg = {
      .timer_ms = watchdog_hw->scratch[1],
      .wake_pin = (uint8_t)wake,
      .wake_level = (panio_wake_level_t)(wake >> 8 & 1),
  };
  if (is_gpio(cfg.wake_pin)) gpio_set_pulls(cfg.wake_pin, wake >> 16 & 1, wake >> 17 & 1);
  sleep_now(&cfg);
}

/* When this core cannot shut down the drivers, the chip restarts and panio_hal_init sleeps before
 * it starts them. That releases all outputs. The pulls of the wake pin are carried over. */
static _Noreturn void sleep_after_reboot(const panio_sleep_cfg_t *cfg) {
  uint8_t pin = cfg->wake_pin;
  uint32_t pulls = is_gpio(pin) ? gpio_is_pulled_up(pin) | gpio_is_pulled_down(pin) << 1 : 0;
  watchdog_hw->scratch[1] = cfg->timer_ms;
  watchdog_hw->scratch[2] = pin | (uint32_t)cfg->wake_level << 8 | pulls << 16;
  watchdog_hw->scratch[3] = (uintptr_t)resume_sleep;
  reboot(SLEEP_REQUEST);
}

/* The request brings the address of its handler, so that only programs that sleep link one. */
static void take_sleep_request(void) {
  if (watchdog_hw->scratch[0] != (SLEEP_MARKER | SLEEP_REQUEST)) return;
  watchdog_hw->scratch[0] = 0;
  if (!(watchdog_hw->reason & WATCHDOG_REASON_FORCE_BITS) || !watchdog_caused_reboot()) return;
  ((void (*)(void))(uintptr_t)watchdog_hw->scratch[3])();
}

_Noreturn void panio_hal_deep_sleep(const panio_sleep_cfg_t *cfg) {
  flush_output();
  if (!owns_drivers()) sleep_after_reboot(cfg);
  stop_core1();
  stop_drivers();
  sleep_now(cfg);
}

void panio_hal_init(void) {
  take_sleep_request();
  stdio_usb_init();
  claim_core_alarm();
#if (defined(PANIO_USE_WIFI) && PANIO_USE_WIFI) || (defined(PANIO_USE_BLE) && PANIO_USE_BLE)
  panio_rp2_cyw43_init();
#endif
}

#if PANIO_CORES > 1

static void (*core1_entry)(void);

#if defined(PANIO_USE_PERSIST) && PANIO_USE_PERSIST
static void accept_notifications(void) { multicore_lockout_victim_init(); }
#else
/* The interrupt itself is the message: it ends the target core's WFI. */
static void on_fifo_irq(void) {
  multicore_fifo_drain();
  multicore_fifo_clear_irq();
}

static void accept_notifications(void) {
  uint irq = SIO_FIFO_IRQ_NUM(get_core_num());
  multicore_fifo_clear_irq();
  irq_set_enabled(irq, true);
}
#endif

static void core1_main(void) {
  claim_core_alarm();
  accept_notifications();
  core1_entry();
}

void panio_hal_core1_launch(void (*entry)(void)) {
  core1_entry = entry;
#if defined(PANIO_USE_PERSIST) && PANIO_USE_PERSIST
  accept_notifications();
  multicore_launch_core1(core1_main);
  while (!multicore_lockout_ready()) tight_loop_contents();
#else
  irq_set_exclusive_handler(SIO_FIFO_IRQ_NUM(0), on_fifo_irq);
#if SIO_FIFO_IRQ_NUM(0) != SIO_FIFO_IRQ_NUM(1)
  irq_set_exclusive_handler(SIO_FIFO_IRQ_NUM(1), on_fifo_irq);
#endif
  multicore_launch_core1(core1_main);
  accept_notifications();
#endif
}

void panio_hal_core_notify(uint8_t target_core) {
#if defined(PANIO_USE_PERSIST) && PANIO_USE_PERSIST
  /* The SDK owns the FIFO for flash lockout. Each executor already has an alarm IRQ. */
  if (target_core != get_core_num()) hardware_alarm_force_irq(core_alarm[target_core]);
#else
  /* A full FIFO means that a notification is already pending there. */
  if (target_core != get_core_num()) multicore_fifo_push_timeout_us(0, 0);
#endif
}

uint8_t panio_hal_core_id(void) { return (uint8_t)get_core_num(); }

#endif
