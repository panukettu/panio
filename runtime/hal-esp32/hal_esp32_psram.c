/* External RAM through the capability allocator of ESP-IDF. */

#if defined(PANIO_USE_PSRAM) && PANIO_USE_PSRAM

#include "hal_esp32_internal.h"

#include "esp_heap_caps.h"
#include "sdkconfig.h"

#define PSRAM_CAPS (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)

#if defined(CONFIG_SPIRAM_BOOT_INIT) && CONFIG_SPIRAM_BOOT_INIT

static void add_psram(void) {}

#else

#include <sys/lock.h>

#include "esp_private/esp_psram_extram.h"
#include "esp_psram.h"

/* The quad SDK leaves the chip off at boot. Without one, allocations keep returning NULL. */
static void add_psram(void) {
  static _lock_t lock;
  static bool tried;
  _lock_acquire(&lock);
  if (!tried && esp_psram_init() == ESP_OK) esp_psram_extram_add_to_heap_allocator();
  tried = true;
  _lock_release(&lock);
}

#endif

void *panio_hal_psram_alloc(size_t bytes) {
  add_psram();
  return heap_caps_malloc(bytes, PSRAM_CAPS);
}

void panio_hal_psram_free(void *ptr) { heap_caps_free(ptr); }

size_t panio_hal_psram_free_bytes(void) {
  add_psram();
  return heap_caps_get_free_size(PSRAM_CAPS);
}

#else

typedef int panio_esp32_psram_unused_t;

#endif
