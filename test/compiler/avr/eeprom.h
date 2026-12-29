#ifndef TEST_EEPROM_H
#define TEST_EEPROM_H
#include <stdbool.h>
#include <stdint.h>

#define E2END 1023
extern uint8_t eeprom[E2END + 1];
extern uint8_t cuts[128][E2END + 1];
extern unsigned writes;
uint32_t eeprom_read_dword(const uint32_t *address);
bool eeprom_is_ready(void);
void eeprom_update_byte(uint8_t *address, uint8_t value);
#endif
