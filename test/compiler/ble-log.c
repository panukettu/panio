/* A phone writes "one", and the log goes to stdout. */
#include "harness.h"

int main(void) {
  mock_reset(0);
  panio_app_init();
  mock_ble_link(true);
  mock_ble_write(0, "one", 3);
  mock_run_for(panio_app_rt0(), 100);
  fwrite(mock.log.bytes, 1, mock.log.len, stdout);
  return 0;
}
