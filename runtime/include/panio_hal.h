#ifndef PANIO_HAL_H
#define PANIO_HAL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifndef PANIO_CORES
#define PANIO_CORES 1
#endif

#define PANIO_PIN_NONE 0xFF

typedef enum {
  PANIO_OK = 0,
  PANIO_ERR_NACK,
  PANIO_ERR_BUS,
  PANIO_ERR_TIMEOUT,
  PANIO_ERR_ARB,
  PANIO_ERR_FRAMING,
  PANIO_ERR_OVERRUN,
  PANIO_ERR_INVALID,
  PANIO_ERR_BUSY
} panio_err_t;

typedef enum { PANIO_GPIO_INPUT = 0, PANIO_GPIO_OUTPUT, PANIO_GPIO_OPEN_DRAIN } panio_gpio_mode_t;

typedef enum { PANIO_GPIO_PULL_NONE = 0, PANIO_GPIO_PULL_UP, PANIO_GPIO_PULL_DOWN } panio_gpio_pull_t;

typedef enum {
  PANIO_GPIO_EDGE_NONE = 0,
  PANIO_GPIO_EDGE_RISE,
  PANIO_GPIO_EDGE_FALL,
  PANIO_GPIO_EDGE_BOTH
} panio_gpio_edge_t;

typedef enum {
  PANIO_NEOPIXEL_GRB = 0,
  PANIO_NEOPIXEL_RGB,
  PANIO_NEOPIXEL_GRBW,
  PANIO_NEOPIXEL_RGBW
} panio_neopixel_order_t;

/* ---- ISR events (HAL -> executor) ---- */

typedef enum {
  PANIO_EVENT_TASK_WAKE = 0, /* id = task_id of the async operation that completed */
  PANIO_EVENT_GPIO_EDGE      /* id = pin, arg0 = level, arg1 = low 16 bits of now_ms at the edge */
} panio_event_type_t;

typedef struct {
  uint8_t type;
  uint8_t id;
  uint16_t arg0;
  uint16_t arg1;
} panio_isr_event_t;

/* Implemented by runtime/rt, called by HAL ISRs. Routes to the executor of the calling core.
 * Returns false if the event was dropped; PANIO_EVENT_TASK_WAKE is never dropped. */
bool panio_rt_isr_push(panio_isr_event_t event);

/* ---- Lifecycle & timing ---- */

void panio_hal_init(void);
uint32_t panio_hal_now_ms(void);
uint32_t panio_hal_now_us(void);

/* Replaces any armed alarm. A target that is already due must fire immediately. */
void panio_hal_arm_alarm_ms(uint32_t target_ms);

/* Called and returns with IRQs masked. An IRQ raised at any point after masking must end the sleep. */
void panio_hal_sleep_until_irq(void);

uint32_t panio_hal_irq_save(void);
void panio_hal_irq_restore(uint32_t state);

/* ---- GPIO ---- */

void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull);
bool panio_hal_gpio_read(uint8_t pin);
void panio_hal_gpio_write(uint8_t pin, bool level);
void panio_hal_gpio_toggle(uint8_t pin);
void panio_hal_gpio_watch_edge(uint8_t pin, panio_gpio_edge_t edge);

/* ---- PWM ---- */

panio_err_t panio_hal_pwm_configure(uint8_t pin, uint32_t freq_hz);
void panio_hal_pwm_set_duty_u16(uint8_t pin, uint16_t duty);
void panio_hal_pwm_stop(uint8_t pin);

/* ---- Async operations ----
 * PANIO_OK: started. Buffers and out-pointers must stay valid until the HAL writes the results and
 * pushes exactly one PANIO_EVENT_TASK_WAKE for task_id.
 * Anything else: not started, out-pointers untouched, no wake follows. */

panio_err_t panio_hal_adc_read_async(uint8_t pin, uint8_t task_id, uint16_t *out_value);

panio_err_t panio_hal_i2c_configure(uint8_t bus, uint8_t sda, uint8_t scl, uint32_t freq_hz);
panio_err_t panio_hal_i2c_write_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t tx_len,
                                      uint8_t task_id, panio_err_t *out_err);
panio_err_t panio_hal_i2c_read_async(uint8_t bus, uint8_t addr, uint8_t *rx, uint16_t rx_len,
                                     uint8_t task_id, panio_err_t *out_err);
panio_err_t panio_hal_i2c_write_read_async(uint8_t bus, uint8_t addr, const uint8_t *tx,
                                           uint16_t tx_len, uint8_t *rx, uint16_t rx_len,
                                           uint8_t task_id, panio_err_t *out_err);

/* SPI lengths are size_t: one 240x240 rgb565 frame is 115,200 B.
 * miso and cs accept PANIO_PIN_NONE. */
panio_err_t panio_hal_spi_configure(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck, uint8_t cs,
                                    uint32_t freq_hz, uint8_t mode);
panio_err_t panio_hal_spi_write_async(uint8_t bus, const uint8_t *tx, size_t len, uint8_t task_id,
                                      panio_err_t *out_err);
panio_err_t panio_hal_spi_transfer_async(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                         uint8_t task_id, panio_err_t *out_err);

/* uart_read completes as soon as at least one byte is available; out_len <= cap. */
panio_err_t panio_hal_uart_configure(uint8_t bus, uint8_t tx, uint8_t rx, uint32_t baud);
panio_err_t panio_hal_uart_write_async(uint8_t bus, const uint8_t *tx, uint16_t tx_len,
                                       uint8_t task_id, panio_err_t *out_err);
panio_err_t panio_hal_uart_read_async(uint8_t bus, uint8_t *rx, uint16_t cap, uint16_t *out_len,
                                      uint8_t task_id, panio_err_t *out_err);
void panio_hal_uart_log(const char *msg);

#ifdef __AVR__
#include <avr/pgmspace.h>
void panio_hal_uart_log_p(PGM_P msg);
#define PANIO_LOG_LIT(s) panio_hal_uart_log_p(PSTR(s))
#define PANIO_PROGMEM PROGMEM
#define PANIO_READ_U8(p) pgm_read_byte(p)
#else
#define PANIO_LOG_LIT(s) panio_hal_uart_log(s)
#define PANIO_PROGMEM
#define PANIO_READ_U8(p) (*(const uint8_t *)(p))
#endif

panio_err_t panio_hal_neopixel_write_async(uint8_t pin, const uint8_t *buf, uint16_t len,
                                           panio_neopixel_order_t order, uint8_t task_id);

/* ---- Dual-core ---- */

#if PANIO_CORES > 1
void panio_hal_core1_launch(void (*entry)(void));
/* Raises an IRQ on target_core so that a pending or upcoming sleep_until_irq there returns. */
void panio_hal_core_notify(uint8_t target_core);
uint8_t panio_hal_core_id(void);
#endif

#endif
