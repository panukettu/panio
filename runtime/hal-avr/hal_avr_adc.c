#include "avr_internal.h"

#include <avr/interrupt.h>
#include <avr/pgmspace.h>

#define NO_CHANNEL 0xFF

static struct {
  uint16_t *out_value;
  volatile uint8_t owner;
} adc;

static void adc_complete(uint16_t raw);

#if defined(__AVR_ATmega4809__)
static uint8_t adc_channel(uint8_t pin) { return pin >= 14 && pin <= 19 ? pin - 14 : NO_CHANNEL; }

static void adc_start(uint8_t channel) {
  ADC0.CTRLC = ADC_SAMPCAP_bm | ADC_REFSEL_VDDREF_gc | ADC_PRESC_DIV16_gc;
  ADC0.MUXPOS = channel;
  ADC0.INTCTRL = ADC_RESRDY_bm;
  ADC0.CTRLA = ADC_RESSEL_10BIT_gc | ADC_ENABLE_bm;
  ADC0.COMMAND = ADC_STCONV_bm;
}

/* Reading RES clears the interrupt flag. */
ISR(ADC0_RESRDY_vect) { adc_complete(ADC0.RES); }
#else
static uint8_t adc_channel(uint8_t pin) {
#if defined(__AVR_ATmega328P__)
  return pin >= 14 && pin <= 21 ? pin - 14 : NO_CHANNEL;
#else
  static const uint8_t channels[] PROGMEM = {
      NO_CHANNEL, NO_CHANNEL, NO_CHANNEL, NO_CHANNEL, 8, NO_CHANNEL, 10,         NO_CHANNEL,
      11,         12,         13,         NO_CHANNEL, 9, NO_CHANNEL, NO_CHANNEL, NO_CHANNEL,
      NO_CHANNEL, NO_CHANNEL, 7,          6,          5, 4,          1,          0};
  return pin < sizeof channels ? pgm_read_byte(&channels[pin]) : NO_CHANNEL;
#endif
}

static void adc_start(uint8_t channel) {
  ADMUX = _BV(REFS0) | (channel & 7);
#if defined(__AVR_ATmega32U4__)
  ADCSRB = channel & 8 ? _BV(MUX5) : 0;
#endif
  ADCSRA = _BV(ADEN) | _BV(ADSC) | _BV(ADIE) | _BV(ADPS2) | _BV(ADPS1) | _BV(ADPS0);
}

ISR(ADC_vect) { adc_complete(ADC); }
#endif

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
  panio_avr_complete(&adc.owner, NULL, PANIO_OK);
}
