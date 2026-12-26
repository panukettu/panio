/* Feeds a UART the lines "ok" and "no" in turn, and prints the log and what was sent. */
#include "harness.h"

int main(void) {
  mock_reset(0);
  mock.uart_rx.len = 6;
  memcpy(mock.uart_rx.bytes, "ok\nno\n", 6);
  panio_app_init();
  mock_run_for(panio_app_rt0(), 200);
  printf("%.*s|%.*s", mock.log.len, (const char *)mock.log.bytes, mock.uart_tx.len,
         (const char *)mock.uart_tx.bytes);
#ifdef PANIO_HEAP_H
  CHECK(panio_heap_used() == 0);
#endif
  return 0;
}
