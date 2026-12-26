/* Runs array-heap.ts, and checks that its last array gave its memory back. */
#include "harness.h"
#include "panio_heap.h"

int main(void) {
  mock_reset(0);
  panio_app_init();
#if PANIO_CORES > 1
  mock_core = 1;
  panio_app_core1_init();
  mock_run_for(panio_app_rt1(), 1);
  mock_core = 0;
#endif
  mock_run_for(panio_app_rt0(), 2000);
  CHECK(panio_heap_peak() > 0);
  CHECK(panio_heap_used() == 0);
  fwrite(mock.log.bytes, 1, mock.log.len, stdout);
  return 0;
}
