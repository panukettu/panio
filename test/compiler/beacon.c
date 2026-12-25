/* BLE advertising without characteristics on a picow. */
#include "harness.h"

int main(void) {
  mock_reset(0);
  panio_app_init();
  panio_rt_t *rt = panio_app_rt0();
  CHECK(mock.ble.char_count == 0 && strcmp(mock.ble.name, "panio") == 0);
  mock.ble.start_result = PANIO_BLE_INVALID_UUID;
  mock_run_for(rt, 5);
  CHECK_LOG("busy invalid_uuid ");
  mock.ble.start_result = PANIO_BLE_OK;
  mock_run_for(rt, 10);
  CHECK_LOG("ok ");
  CHECK(mock.ble.advertising);
  return 0;
}
