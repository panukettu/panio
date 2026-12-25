/* Blink, button and log on an arduino-nano. */
#include "harness.h"

enum { LED = 13, BTN = 2 };

int main(void) {
  mock_reset(0);
  panio_app_init();
  panio_rt_t *rt = panio_app_rt0();
  mock_run_for(rt, 100);
  CHECK(mock.levels[LED]);
  mock_run_for(rt, 250);
  CHECK(!mock.levels[LED]);
  CHECK_LOG("ready");
  mock_gpio_edge(BTN, false);
  mock_run_for(rt, 50);
  mock_gpio_edge(BTN, true);
  mock_run_for(rt, 50);
  CHECK_LOG("pressed");
  mock_run_for(rt, 100);
  CHECK(mock.levels[LED]);
  return 0;
}
