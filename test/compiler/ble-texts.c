/* A phone writes "one" and later "two", while the program keeps what it read before. */
#include "harness.h"
#include "panio_heap.h"

static void write(const char *text) {
  mock_ble_write(0, text, (uint16_t)strlen(text));
  mock_run_for(panio_app_rt0(), 10);
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  mock_ble_link(true);
  write("one");
  write("two");
  CHECK_LOG("one two changed one>two one,two one ");
  return 0;
}
