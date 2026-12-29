#include "persist-boot.h"
#include "hardware/flash.h"
#include "hardware/dma.h"
#include "pico/flash.h"

_Alignas(uint32_t) uint8_t flash[2 * FLASH_SECTOR_SIZE];
dma_channel_hw_t channels[NUM_DMA_CHANNELS];
static unsigned writes, erases;
static bool safe, damage;

int flash_safe_execute(void (*fn)(void *), void *data, uint32_t timeout) {
  (void)timeout;
  safe = true;
  channels[1].read_addr = XIP_BASE + 12;
  fn(data);
  channels[1].read_addr = 0;
  safe = false;
  return PICO_OK;
}

void flash_range_erase(uint32_t offset, size_t bytes) {
  CHECK(safe && !channels[1].busy && bytes == FLASH_SECTOR_SIZE && writes == 32 && !offset);
  memset(flash + offset, 0xff, bytes);
  erases++;
}

void flash_range_program(uint32_t offset, const uint8_t *src, size_t bytes) {
  CHECK(safe && !channels[1].busy && bytes == FLASH_PAGE_SIZE && offset == writes * bytes % sizeof flash);
  for (size_t i = 0; i < bytes; i++) CHECK(flash[offset + i] == 0xff);
  memcpy(flash + offset, src, bytes);
  if (damage) flash[offset + 16] ^= 1;
  writes++;
}

static void tick(void) { panio_rt_step(panio_app_rt1()); }

static void run_both(unsigned ms) {
  panio_hal_core1_launch(tick);
  mock_core1_join();
  mock_run_for(panio_app_rt0(), ms);
}

int main(int argc, char **argv) {
  if (argc > 1) {
    restore(argv, flash, sizeof flash);
    return 0;
  }
  memset(flash, 0xff, sizeof flash);
  mock_reset(0);
  panio_app_init();
  CHECK_LOG("0 false auto ");
  panio_hal_core1_launch(panio_app_core1_init);
  mock_core1_join();
  channels[0] = (dma_channel_hw_t){SRAM_BASE, true};
  run_both(2100);
  CHECK(writes == 1);
  run_both(2500);
  CHECK(writes == 1);
  for (unsigned i = 0; i < 31; i++) run_both(2100);
  channels[1].busy = true;
  run_both(2050);
  CHECK(writes == 32 && erases == 0);
  channels[1].busy = false;
  damage = true;
  mock_run_for(panio_app_rt0(), 50);
  CHECK(writes == 33 && erases == 1);
  CHECK_LOG("panio: persist write failed");
  reboot(argv[0], flash, sizeof flash, "31 true auto ");
  damage = false;
  run_both(2100);
  CHECK(writes == 34);
  reboot(argv[0], flash, sizeof flash, "33 true auto ");
  return 0;
}
