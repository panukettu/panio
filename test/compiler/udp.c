/* A socket that fills arrays of every kind, for radios.test.ts. */
#include "stash.h"

#define FEED(ip, port, ...)                             \
  do {                                                  \
    const uint8_t bytes[] = {__VA_ARGS__};              \
    mock_udp_feed(0, ip, port, bytes, sizeof bytes);    \
    run_until(mock.now_ms + 1);                         \
  } while (0)

static void check_boot(void) {
  CHECK(mock.wifi.power_save);
  run_until(1);
  CHECK_LOG("taken;");
  CHECK(!mock.wifi.power_save && mock.udp[0].port == 700 && mock.udp[1].port == 0);
}

static void check_arrays(void) {
  FEED("192.168.100.200", 65535, 1, 2);
  CHECK_LOG("192.168.100.200:65535 2 [1,2,0,0];bytes 1,2,0,0;");
  mock_udp_feed(0, "10.0.0.9", 5, NULL, 0);
  run_until(3);
  CHECK_LOG("10.0.0.9:5 0 [1,2];sent;");
  CHECK(strcmp(mock.udp[0].tx_ip, "10.0.0.2") == 0 && mock.udp[0].tx_port == 7);
  CHECK_SENT(mock.udp[0].tx, 'h', 'i');
}

/* Too long for the array, then for the queue; neither spills over or leaves anything behind. */
static void check_overflow(void) {
  FEED("10.0.0.9", 5, 3, 4, 5, 6, 7);
  CHECK_LOG("buffer_overflow [3,4,5,6];bytes 3,4,5,6;");
  FEED("10.0.0.9", 5, 8, 8, 8, 8, 8, 8, 8, 8);
  CHECK_LOG("buffer_overflow [8,8,8,8];bytes 8,8,8,8;");
  mock_udp_feed(0, "10.0.0.9", 5, NULL, 0);
  run_until(mock.now_ms + 1);
  CHECK_LOG("10.0.0.9:5 0 [8,8,8,8];");
}

static void check_queue(void) {
  for (uint8_t i = 1; i <= 4; i++) mock_udp_feed(0, "10.0.0.9", i, &i, 1);
  run_until(mock.now_ms + 1);
  CHECK_LOG(
      "10.0.0.9:1 1 [1,8,8,8];bytes 1,8,8,8;"
      "10.0.0.9:2 1 [2,8,8,8];bytes 2,8,8,8;"
      "10.0.0.9:3 1 [3,8,8,8];bytes 3,8,8,8;");
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  check_boot();
  check_arrays();
  check_overflow();
  check_queue();
  return 0;
}
