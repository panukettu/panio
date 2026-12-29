#ifndef PANIO_AVR_INTERNAL_H
#define PANIO_AVR_INTERNAL_H

#include "panio_hal.h"

#ifndef F_CPU
#define F_CPU 16000000UL
#endif

#if defined(__AVR_ATmega328P__)
enum { PIN_SDA = 18, PIN_SCL = 19, PIN_MOSI = 11, PIN_MISO = 12, PIN_SCK = 13, PIN_SS = 10 };
#elif defined(__AVR_ATmega32U4__)
enum { PIN_SDA = 2, PIN_SCL = 3, PIN_MOSI = 16, PIN_MISO = 14, PIN_SCK = 15, PIN_SS = 17 };
#elif defined(__AVR_ATmega4809__)
enum {
  PIN_SDA = 20,
  PIN_SCL = 21,
  PIN_MOSI = 32,
  PIN_MISO = 33,
  PIN_SCK = 34,
  PIN_SS = PANIO_PIN_NONE
};
#endif

void panio_avr_output(uint8_t id, bool initial_high);
void panio_avr_complete(volatile uint8_t *owner, panio_err_t *out_err, panio_err_t err);
void panio_avr_scan_edges(void);
void panio_avr_watch_edge(uint8_t id, panio_gpio_edge_t edge);
_Noreturn void panio_avr_deep_sleep(const panio_sleep_cfg_t *cfg);

#endif
