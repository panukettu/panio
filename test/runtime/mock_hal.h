#ifndef PANIO_MOCK_HAL_H
#define PANIO_MOCK_HAL_H

#include "panio_rt.h"

#define MOCK_PINS 65
#define MOCK_IRQ_QUEUE 8
#define MOCK_CAPTURE 2048

typedef struct {
  uint8_t bytes[MOCK_CAPTURE];
  uint16_t len;
} mock_capture_t;

typedef struct {
  uint32_t now_ms;
  bool levels[MOCK_PINS];
  uint16_t duty[MOCK_PINS];
  uint16_t adc[MOCK_PINS];
  uint8_t i2c_addr;
  panio_err_t i2c_result;
  uint8_t i2c_reply[32];
  mock_capture_t i2c_tx;
  mock_capture_t spi_tx;
  mock_capture_t uart_tx;
  mock_capture_t uart_rx;
  mock_capture_t neopixel_tx;
  mock_capture_t log;
} mock_hal_t;

extern mock_hal_t mock;

/* Resets the virtual board with its clock at now_ms. */
void mock_reset(uint32_t now_ms);

/* Runs the production panio_rt_run loop for ms of virtual time. Time only passes while the
 * executor sleeps or a callback calls mock_busy_ms. */
void mock_run_for(panio_rt_t *rt, uint32_t ms);
void mock_busy_ms(uint32_t ms);

void mock_gpio_edge(uint8_t pin, bool level);
void mock_gpio_edge_at(uint32_t at_ms, uint8_t pin, bool level);
/* Fires after the executor has gone idle but before it masks IRQs to sleep. */
void mock_gpio_edge_before_sleep(uint8_t pin, bool level);

#if PANIO_CORES > 1
extern _Thread_local uint8_t mock_core;
extern _Atomic uint32_t mock_notified[PANIO_CORES];
void mock_core1_join(void);
#endif

#endif
