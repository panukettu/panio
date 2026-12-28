/* External RAM through the capability allocator of ESP-IDF. */

#if defined(PANIO_USE_PSRAM) && PANIO_USE_PSRAM

#include "hal_esp32_internal.h"

#include "esp_heap_caps.h"
#include "sdkconfig.h"

#define PSRAM_CAPS (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)

#if !CONFIG_SPIRAM_BOOT_INIT

#include "esp_private/esp_psram_extram.h"
#include "esp_private/startup_internal.h"
#include "esp_psram.h"

/* The quad SDK leaves the chip off at boot. It starts here before the second core runs, and joins
 * the heap that ESP-IDF creates at priority 100. Without a chip, allocations return NULL. */
ESP_SYSTEM_INIT_FN(panio_psram_hw, CORE, BIT(0), 99) {
  esp_psram_init();
  return ESP_OK;
}

ESP_SYSTEM_INIT_FN(panio_psram_heap, CORE, BIT(0), 103) {
  return esp_psram_is_initialized() ? esp_psram_extram_add_to_heap_allocator() : ESP_OK;
}

#endif

void panio_esp32_psram_link(void) {}

void *panio_hal_psram_alloc(size_t bytes) { return heap_caps_malloc(bytes, PSRAM_CAPS); }

void panio_hal_psram_free(void *ptr) { heap_caps_free(ptr); }

size_t panio_hal_psram_free_bytes(void) { return heap_caps_get_free_size(PSRAM_CAPS); }

#else

typedef int panio_esp32_psram_unused_t;

#endif
