/* Prints when each save happens and what is in it. */
#include "harness.h"
#include "nvs_flash.h"

int nvs_flash_init_partition(const char *name) { return (void)name, ESP_OK; }
int nvs_flash_erase_partition(const char *name) { return (void)name, ESP_FAIL; }

int nvs_open_from_partition(const char *name, const char *space, int mode, nvs_handle_t *out) {
  (void)name, (void)space, (void)mode;
  *out = 1;
  return ESP_OK;
}

int nvs_get_blob(nvs_handle_t handle, const char *key, void *data, size_t *bytes) {
  return (void)handle, (void)key, (void)data, (void)bytes, ESP_FAIL;
}

int nvs_set_blob(nvs_handle_t handle, const char *key, const void *data, size_t bytes) {
  (void)handle, (void)key;
  const uint32_t *words = data;
  printf("%u:%u ", (unsigned)(mock.now_ms - START_MS), (unsigned)words[bytes / 4 - 1]);
  return ESP_OK;
}

int nvs_commit(nvs_handle_t handle) { return (void)handle, ESP_OK; }

int main(void) {
  mock_reset(START_MS);
  panio_app_init();
  mock_run_for(panio_app_rt0(), RUN_MS);
  return 0;
}
