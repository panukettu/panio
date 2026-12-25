/* Three presses within one run of an async handler. */
#include "harness.h"

enum { BTN = 15 };

int main(void) {
  mock_reset(0);
  panio_app_init();
  panio_rt_t *rt = panio_app_rt0();
  for (int press = 0; press < 3; press += 1) {
    mock_gpio_edge(BTN, false);
    mock_run_for(rt, 50);
    mock_gpio_edge(BTN, true);
    mock_run_for(rt, 50);
  }
  CHECK_LOG("start ");
  /* Runs follow each other; the slower watcher runs once more with the latest count. */
  mock_run_for(rt, 3000);
  CHECK_LOG("end start end start count 1 end count 3 ");
  return 0;
}
