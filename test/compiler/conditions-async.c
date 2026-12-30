/* Turns a potentiometer that a program watches, which sleeps between the measurements. */
#include "harness.h"

enum { POT = 26 };

static void turn(uint16_t value, uint32_t ms) {
  mock.adc[POT] = value;
  mock_run_for(panio_app_rt0(), ms);
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  turn(6554, 2);
  CHECK_LOG("");

  uint32_t deadline_ms = 0;
  CHECK(!panio_rt_step(panio_app_rt0()));
  CHECK(panio_rt_next_deadline_ms(panio_app_rt0(), &deadline_ms));
  CHECK(deadline_ms == 21); /* the measurement took 1 ms */

  turn(6554, 300);
  CHECK_LOG("");
  turn(65535, 100);
  CHECK_LOG("1->10 high ");
  turn(65535, 300);
  CHECK_LOG("");
  turn(0, 100);
  CHECK_LOG("10->0 ");
  turn(65535, 100);
  CHECK_LOG("0->10 high ");
  return 0;
}
