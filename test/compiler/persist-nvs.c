#define _POSIX_C_SOURCE 200809L
#include "persist-boot.h"
#include "nvs_flash.h"
#include "panio_persist.h"
#include <time.h>

static struct {
  int error;
  size_t bytes;
  uint8_t blob[2][128];
} disk;
static unsigned writes;
static _Atomic bool started, done;

int nvs_flash_init_partition(const char *name) {
  CHECK(!strcmp(name, "panio"));
  return disk.error;
}

int nvs_flash_erase_partition(const char *name) {
  CHECK(!strcmp(name, "panio") && disk.error);
  memset(&disk, 0, sizeof disk);
  return ESP_OK;
}

int nvs_open_from_partition(const char *name, const char *space, int mode, nvs_handle_t *out) {
  CHECK(!strcmp(name, "panio") && !strcmp(space, "settings") && mode == NVS_READWRITE);
  *out = 1;
  return ESP_OK;
}

int nvs_get_blob(nvs_handle_t handle, const char *key, void *data, size_t *bytes) {
  CHECK(handle == 1);
  if (!disk.bytes && *key == 'a') return ESP_ERR_NVS_TYPE_MISMATCH;
  *bytes = disk.bytes;
  if (data) {
    CHECK(*bytes && *bytes <= sizeof disk.blob[0]);
    memcpy(data, disk.blob[*key - 'a'], *bytes);
  }
  return ESP_OK;
}

static void core1(void) {
  panio_app_core1_init();
  started = true;
  panio_rt_step(panio_app_rt1());
  panio_persist_flush();
  done = true;
}

int nvs_set_blob(nvs_handle_t handle, const char *key, const void *data, size_t bytes) {
  CHECK(handle == 1 && bytes <= sizeof disk.blob[0]);
  if (!writes) {
    CHECK(!mock_core);
    panio_hal_core1_launch(core1);
    while (!started) {}
    nanosleep(&(struct timespec){.tv_nsec = 20000000}, NULL);
    CHECK(!done);
  }
  CHECK(*key == (char)('a' + writes));
  writes++;
  disk.bytes = bytes;
  memcpy(disk.blob[*key - 'a'], data, bytes);
  return ESP_OK;
}

int nvs_commit(nvs_handle_t handle) { return handle == 1 ? ESP_OK : ESP_FAIL; }

int main(int argc, char **argv) {
  if (argc > 1) {
    restore(argv, &disk, sizeof disk);
    CHECK(!disk.error);
    return 0;
  }
  disk.error = ESP_ERR_NVS_NO_FREE_PAGES;
  reboot(argv[0], &disk, sizeof disk, "0");
  disk.error = ESP_ERR_NVS_NEW_VERSION_FOUND;
  reboot(argv[0], &disk, sizeof disk, "0");
  disk.error = ESP_OK;
  mock_reset(0);
  panio_app_init();
  mock.now_ms = 2000;
  panio_rt_step(panio_app_rt0());
  mock_core1_join();
  CHECK(done && writes == 2);
  reboot(argv[0], &disk, sizeof disk, "2");
  return 0;
}
