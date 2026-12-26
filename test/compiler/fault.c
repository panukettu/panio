/* Runs a program whose array has too little room, and prints what it logs before the reset. */
#include "harness.h"

int main(void) {
  jmp_buf caught;
  mock_reset(0);
  mock.reset_jmp = &caught;
  panio_app_init();
  if (setjmp(caught) == 0) mock_run_for(panio_app_rt0(), 100);
  CHECK(mock.reset);
  fwrite(mock.log.bytes, 1, mock.log.len, stdout);
  return 0;
}
