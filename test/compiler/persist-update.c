#include "harness.h"
#include <avr/eeprom.h>

int main(void) {
  mock_reset(0);
#ifdef IMAGE
  for (unsigned i = 0; i < sizeof eeprom; i++) CHECK(sscanf(&IMAGE[2 * i], "%2hhx", &eeprom[i]) == 1);
  panio_app_init();
  fwrite(mock.log.bytes, 1, mock.log.len, stdout);
#else
  jmp_buf sleep;
  mock.reset_jmp = &sleep;
  if (!setjmp(sleep)) {
    panio_app_init();
    mock_run_for(panio_app_rt0(), 3000);
  }
  CHECK(mock.reset && writes);
  for (unsigned i = 0; i < sizeof eeprom; i++) printf("%02x", eeprom[i]);
#endif
  return 0;
}
