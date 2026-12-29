#include "persist-boot.h"
#include <avr/eeprom.h>

int main(int argc, char **argv) {
  if (argc > 1) {
    restore(argv, eeprom, sizeof eeprom);
    mock_run_for(panio_app_rt0(), 100);
    CHECK_LOG(argv[2][0] == '6' ? "63->64 63->64 " : "42->43 42->43 ");
    return 0;
  }
  memset(eeprom, 0xff, sizeof eeprom);
  mock_reset(UINT32_MAX - 1000);
  panio_app_init();
  panio_rt_t *rt = panio_app_rt0();
  mock_run_for(rt, 2099);
  CHECK(!writes);
  mock_run_for(rt, 1);
  CHECK(writes == 1);
  mock_run_for(rt, 4199);
  writes = 0;
  memcpy(cuts[writes++], eeprom, sizeof eeprom);
  mock_run_for(rt, 180);
  CHECK(writes > 2 && writes < 20);
  for (unsigned i = 0; i < writes; i++) {
    reboot(argv[0], cuts[i], sizeof eeprom, i + 1 == writes ? "63 true manual " : "42 false auto ");
  }
  eeprom[16] ^= 1;
  reboot(argv[0], eeprom, sizeof eeprom, "42 false auto ");
  return 0;
}
