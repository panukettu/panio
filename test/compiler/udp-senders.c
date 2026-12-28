/* Two tasks that take turns on one socket, and one task with two sockets, for radios.test.ts. */
#include "stash.h"

static void feed(uint8_t slot, const char *ip) {
  mock_udp_feed(slot, ip, 9, "x", 1);
  run_until(mock.now_ms + 1);
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  run_until(1);
  feed(0, "10.0.0.1");
  feed(1, "192.168.100.200");
  run_until(10);
  feed(0, "172.16.0.22");
  run_until(60);
  CHECK_LOG("first 10.0.0.1 192.168.100.200;second 172.16.0.22;");
  return 0;
}
