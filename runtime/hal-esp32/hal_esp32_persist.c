#include "panio_persist.h"
#include <stdlib.h>
#include "nvs_flash.h"

#define PARTITION "panio"

static nvs_handle_t handle;
static const char *key(uint16_t slot) { return slot ? "b" : "a"; }

uint32_t panio_hal_persist_word(const uint32_t *data, uint16_t index) { return data[index]; }

void panio_hal_persist_scan(void) {
  esp_err_t err = nvs_flash_init_partition(PARTITION);
  if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
    if (nvs_flash_erase_partition(PARTITION) != ESP_OK) return;
    err = nvs_flash_init_partition(PARTITION);
  }
  if (err != ESP_OK ||
      nvs_open_from_partition(PARTITION, "settings", NVS_READWRITE, &handle) != ESP_OK) return;
  for (uint16_t slot = 0; slot < 2; slot++) {
    size_t bytes = 0;
    if (nvs_get_blob(handle, key(slot), NULL, &bytes) != ESP_OK || !bytes || bytes > 4096) continue;
    uint32_t *data = malloc(bytes);
    if (!data) continue;
    if (nvs_get_blob(handle, key(slot), data, &bytes) == ESP_OK)
      panio_persist_consider(slot, data, bytes);
    free(data);
  }
}

uint16_t panio_hal_persist_write(uint16_t previous, const uint32_t *data, uint16_t bytes) {
  uint16_t slot = previous == 0 ? 1 : 0;
  if (!handle || nvs_set_blob(handle, key(slot), data, bytes) != ESP_OK ||
      nvs_commit(handle) != ESP_OK) return PANIO_PERSIST_NONE;
  return slot;
}
