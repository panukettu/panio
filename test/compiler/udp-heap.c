/* Packets from several senders while the arrays move, for radios.test.ts. */
#include "stash.h"

int main(void) {
  mock_reset(0);
  panio_app_init();
  run_until(5);
  mock_udp_feed(0, "10.0.0.1", 9, (uint8_t[]){1, 2, 3}, 3);
  run_until(20);
  mock_udp_feed(0, "10.0.0.22", 9, (uint8_t[]){4, 5}, 2);
  run_until(35);
  mock_udp_feed(0, "10.0.0.3", 9, (uint8_t[]){6}, 1);
  run_until(40);
  CHECK(strcmp(mock.udp[0].tx_ip, "10.0.0.1") == 0 && mock.udp[0].tx_port == 5);
  CHECK_SENT(mock.udp[0].tx, 6, 1, 7);
  printf("%.*s", mock.log.len, (const char *)mock.log.bytes);
  return 0;
}
