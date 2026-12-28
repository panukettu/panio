/* Conditions on each core that wait for state of the other one, stepped in turns on one thread. */
#include "harness.h"

static void run_core(uint8_t core, uint32_t ms) {
  mock_core = core;
  mock_run_for(core == 0 ? panio_app_rt0() : panio_app_rt1(), ms);
  mock_core = 0;
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  mock_core = 1;
  panio_app_core1_init();
  run_core(1, 1);
  run_core(0, 1);
  CHECK_LOG("");

  uint32_t before = mock_notified[1];
  run_core(0, 10); /* sets `go` */
  CHECK(mock_notified[1] > before);

  before = mock_notified[0];
  run_core(1, 1); /* sees `go`, sets `done` */
  CHECK(mock_notified[0] > before);
  run_core(0, 1);
  CHECK_LOG("done ");
  return 0;
}
