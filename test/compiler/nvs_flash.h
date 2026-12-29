#include <stdint.h>
#include <stddef.h>

typedef int nvs_handle_t;
typedef int esp_err_t;
enum { ESP_OK, ESP_FAIL, ESP_ERR_NVS_NOT_FOUND, ESP_ERR_NVS_TYPE_MISMATCH,
       ESP_ERR_NVS_NO_FREE_PAGES, ESP_ERR_NVS_NEW_VERSION_FOUND, NVS_READWRITE };
#define ESP_ERROR_CHECK(call) do { if ((call) != ESP_OK) abort(); } while (0)
int nvs_flash_init_partition(const char *name);
int nvs_flash_erase_partition(const char *name);
int nvs_open_from_partition(const char *name, const char *space, int mode, nvs_handle_t *out);
int nvs_get_blob(nvs_handle_t handle, const char *key, void *data, size_t *bytes);
int nvs_set_blob(nvs_handle_t handle, const char *key, const void *data, size_t bytes);
int nvs_commit(nvs_handle_t handle);
