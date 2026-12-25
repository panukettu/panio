/* A core 1 producer and a core 0 consumer, stepped in turns on one thread. */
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

  run_core(0, 1); /* the consumer parks on the empty channel */
  uint32_t before = mock_notified[0];
  run_core(1, 1); /* the producer fills it and parks */
  CHECK(mock_notified[0] > before);
  CHECK_LOG("");

  before = mock_notified[1];
  run_core(0, 1);
  CHECK(mock_notified[1] > before);
  CHECK_LOG("10 20 30 40 ");

  before = mock_notified[0];
  run_core(1, 1); /* sends the rest, then writes the shared field */
  CHECK(mock_notified[0] > before);
  run_core(0, 1);
  CHECK_LOG("peak 0->60 50 60 ");
  return 0;
}
