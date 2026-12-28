/* Transfers of arrays that grow or get replaced while the bus is busy, in stash-devices.test.ts. */
#include "stash.h"

int main(void) {
  mock_reset(0);
  panio_app_init();
  run_until(15);
  CHECK_LOG("frame 9;shared 7 8 9 0 of 43;");
  CHECK_SENT(mock.spi_tx, 7, 8, 9, 1, 2, 3, 5, 6);
  run_until(50);
  CHECK_LOG("frame 4;");
  return 0;
}
