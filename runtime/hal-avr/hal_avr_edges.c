#include "avr_internal.h"

#include <avr/interrupt.h>

#if defined(__AVR_ATmega4809__)
ISR(PORTA_PORT_vect) { panio_avr_scan_edges(); }
ISR(PORTB_PORT_vect, ISR_ALIASOF(PORTA_PORT_vect));
ISR(PORTC_PORT_vect, ISR_ALIASOF(PORTA_PORT_vect));
ISR(PORTD_PORT_vect, ISR_ALIASOF(PORTA_PORT_vect));
ISR(PORTE_PORT_vect, ISR_ALIASOF(PORTA_PORT_vect));
ISR(PORTF_PORT_vect, ISR_ALIASOF(PORTA_PORT_vect));
#else
ISR(PCINT0_vect) { panio_avr_scan_edges(); }
#if defined(__AVR_ATmega328P__)
ISR(PCINT1_vect, ISR_ALIASOF(PCINT0_vect));
ISR(PCINT2_vect, ISR_ALIASOF(PCINT0_vect));
#else
ISR(INT0_vect, ISR_ALIASOF(PCINT0_vect));
ISR(INT1_vect, ISR_ALIASOF(PCINT0_vect));
ISR(INT2_vect, ISR_ALIASOF(PCINT0_vect));
ISR(INT3_vect, ISR_ALIASOF(PCINT0_vect));
ISR(INT6_vect, ISR_ALIASOF(PCINT0_vect));
#endif
#endif

/* Both entry points need the pin interrupt vectors, including wake without an edge watcher. */
void panio_hal_gpio_watch_edge(uint8_t id, panio_gpio_edge_t edge) {
  panio_avr_watch_edge(id, edge);
}

__attribute__((OS_task)) _Noreturn void panio_hal_deep_sleep(const panio_sleep_cfg_t *cfg) {
  panio_avr_deep_sleep(cfg);
}
