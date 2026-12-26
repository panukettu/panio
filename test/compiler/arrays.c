/* Runs arrays.ts, whose log is compared to what JavaScript prints. */
#include "harness.h"

int main(void) {
  mock_reset(0);
  panio_app_init();
  mock_run_for(panio_app_rt0(), 2000);
  fwrite(mock.log.bytes, 1, mock.log.len, stdout);
  return 0;
}
