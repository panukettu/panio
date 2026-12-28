/* Writes to a text that a watched function gives, and checks that no copy of it is left. */
#include "harness.h"
#include "panio_heap.h"

static void write(const char *text) {
  mock_ble_write(0, text, (uint16_t)strlen(text));
  mock_run_for(panio_app_rt0(), 1);
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  mock_run_for(panio_app_rt0(), 1);
  mock_ble_link(true);
  write("on");
  write("on");
  CHECK_LOG("->on ");
  write("off");
  write("");
  CHECK_LOG("on->off off-> ");
  CHECK(panio_heap_peak() > 0);
  CHECK(panio_heap_used() == 0);
  return 0;
}
