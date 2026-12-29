#include "panio_persist.h"
#include <string.h>
#include "hardware/flash.h"
#include "hardware/dma.h"
#include "pico/flash.h"

#define SECTOR FLASH_SECTOR_SIZE
#define PAGE FLASH_PAGE_SIZE

static const uint32_t *at(uint16_t slot) {
  return (const uint32_t *)(uintptr_t)(XIP_BASE + PANIO_PERSIST_OFFSET + slot);
}

uint32_t panio_hal_persist_word(const uint32_t *data, uint16_t index) { return data[index]; }

void panio_hal_persist_scan(void) {
  for (uint16_t slot = 0; slot < 2 * SECTOR; slot += PAGE) {
    panio_persist_consider(slot, at(slot), SECTOR - slot % SECTOR);
  }
}

/* A torn page is occupied too. A new build's records can take a different number of pages. */
static uint16_t tail(uint16_t sector) {
  const uint32_t *words = at(sector);
  for (uint16_t i = SECTOR / 4; i; i--) {
    if (words[i - 1] != UINT32_MAX) return ((i * 4 + PAGE - 1) / PAGE) * PAGE;
  }
  return 0;
}

typedef struct {
  uint32_t offset;
  const uint32_t *data;
  uint16_t bytes;
  bool erase;
} flash_write_t;

static void program(void *arg) {
  flash_write_t *write = arg;
  for (unsigned i = 0; i < NUM_DMA_CHANNELS; i++) {
    if (!dma_channel_is_busy(i)) continue;
    uintptr_t src = dma_channel_hw_addr(i)->read_addr;
    if (src >= XIP_BASE && src < SRAM_BASE) {
      write->bytes = 0;
      return;
    }
  }
  if (write->erase) flash_range_erase(write->offset, SECTOR);
  flash_range_program(write->offset, (const uint8_t *)write->data, write->bytes);
}

uint16_t panio_hal_persist_write(uint16_t previous, const uint32_t *data, uint16_t bytes) {
  uint16_t size = ((bytes + PAGE - 1) / PAGE) * PAGE;
  uint16_t sector = previous == PANIO_PERSIST_NONE ? 0 : previous / SECTOR * SECTOR;
  uint16_t used = tail(sector);
  bool erase = false;
  if (used + size > SECTOR) {
    sector ^= SECTOR;
    used = tail(sector);
    erase = used + size > SECTOR;
    if (erase) used = 0;
  }
  uint16_t slot = sector + used;
  flash_write_t write = {PANIO_PERSIST_OFFSET + slot, data, size, erase};
  if (flash_safe_execute(program, &write, UINT32_MAX) != PICO_OK) return PANIO_PERSIST_NONE;
  if (!write.bytes) return PANIO_PERSIST_BUSY;
  return memcmp(at(slot), data, size) == 0 ? slot : PANIO_PERSIST_NONE;
}
