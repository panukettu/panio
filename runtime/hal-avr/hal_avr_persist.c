#include "panio_persist.h"
#include <avr/eeprom.h>

#ifdef EEPROM_SIZE
#define SLOT_BYTES (EEPROM_SIZE / 2)
#else
#define SLOT_BYTES ((E2END + 1) / 2)
#endif

static uint16_t remaining;

void panio_hal_persist_scan(void) {
  remaining = 0;
  panio_persist_consider(0, (const uint32_t *)0, SLOT_BYTES);
  panio_persist_consider(1, (const uint32_t *)SLOT_BYTES, SLOT_BYTES);
}

uint32_t panio_hal_persist_word(const uint32_t *data, uint16_t index) {
  return eeprom_read_dword((const uint32_t *)((uintptr_t)data + index * 4));
}

/* Invalidate the spare first. Its format byte is the last byte restored. */
uint16_t panio_hal_persist_write(uint16_t previous, const uint32_t *data, uint16_t bytes) {
  uint16_t slot = previous == 0 ? 1 : 0;
  uintptr_t start = slot * SLOT_BYTES;
  const uint8_t *src = (const uint8_t *)data;
  if (!remaining) {
    remaining = bytes + 1;
    eeprom_update_byte((uint8_t *)start, 0);
  }
  while (eeprom_is_ready()) {
    if (--remaining == 0) {
      for (uint16_t i = 0; i < bytes / 4; i++) {
        if (panio_hal_persist_word((const uint32_t *)start, i) != data[i]) return PANIO_PERSIST_NONE;
      }
      return slot;
    }
    uint16_t index = remaining - 1;
    eeprom_update_byte((uint8_t *)(start + index), src[index]);
  }
  return PANIO_PERSIST_BUSY;
}
