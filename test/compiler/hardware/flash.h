#include <stddef.h>
#include <stdint.h>

#define FLASH_SECTOR_SIZE 4096
#define FLASH_PAGE_SIZE 256
#define PANIO_PERSIST_OFFSET 0
#define XIP_BASE ((uintptr_t)flash)
extern uint8_t flash[2 * FLASH_SECTOR_SIZE];
void flash_range_erase(uint32_t offset, size_t bytes);
void flash_range_program(uint32_t offset, const uint8_t *src, size_t bytes);
