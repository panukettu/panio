/* Prints what a program logs whose functions return transfers, in stash-devices.test.ts. */
#include "stash.h"

int main(void) {
  mock_reset(0);
  REPLY(9, 8, 7, 6);
  panio_app_init();
  run_until(100);
  printf("%.*s", mock.log.len, (const char *)mock.log.bytes);
  return 0;
}
