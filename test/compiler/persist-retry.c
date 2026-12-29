#include "persist-boot.h"
#include <avr/eeprom.h>

int main(int argc, char **argv) {
  if (argc > 1) {
    restore(argv, eeprom, sizeof eeprom);
    return 0;
  }
  memset(eeprom, 0xff, sizeof eeprom);
  mock_reset(0);
  panio_app_init();
  CHECK_LOG("0");
  panio_rt_t *rt = panio_app_rt0();
  mock_run_for(rt, 2030);
  /* The value has been written, but the header is still in flight. */
  eeprom[16] ^= 1;
  mock_run_for(rt, 100);
  CHECK_LOG("panio: persist write failed");
  unsigned failed = writes;
  mock_run_for(rt, 4369);
  CHECK(writes == failed);
  reboot(argv[0], eeprom, sizeof eeprom, "0");
  mock_run_for(rt, 100);
  CHECK_LOG("");
  reboot(argv[0], eeprom, sizeof eeprom, "42");
  return 0;
}
