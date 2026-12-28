/* A bridge between a BLE central and a UDP server, for track-b-part2.test.ts. */
#include "stash.h"

enum { COMMAND, TELEMETRY };

static bool shows(const void *bytes, uint16_t len, uint16_t notified) {
  const mock_ble_char_t *value = &mock.ble.chars[TELEMETRY];
  return value->len == len && value->notified == notified && memcmp(value->bytes, bytes, len) == 0;
}

static void check_boot(void) {
  run_until(20);
  mock_ble_link(true);
  run_until(30);
  CHECK_LOG("online;");
  CHECK(mock.ble.advertising || mock.ble.connected);
  CHECK(mock.udp[0].port == 4210 && strcmp(mock.wifi.ssid, "home") == 0);
}

static void check_ble_to_udp(void) {
  mock_ble_write(COMMAND, (uint8_t[]){0, 255, 0, 128}, 4);
  run_until(35);
  CHECK(strcmp(mock.udp[0].tx_ip, "10.0.0.2") == 0 && mock.udp[0].tx_port == 4000);
  CHECK_SENT(mock.udp[0].tx, 0, 255, 0, 128);
  mock_ble_write(COMMAND, (uint8_t[]){6, 6}, 2);
  mock_ble_write(COMMAND, (uint8_t[]){7}, 1);
  run_until(40);
  CHECK_LOG("sent 4;sent 2;sent 1;");
  CHECK_SENT(mock.udp[0].tx, 7);
}

static void check_udp_to_ble(void) {
  uint8_t packet[24];
  for (uint8_t i = 0; i < sizeof packet; i++) packet[i] = (uint8_t)(200 + i * 3);
  mock_udp_feed(0, "10.0.0.2", 4000, packet, sizeof packet);
  run_until(50);
  CHECK(shows(packet, sizeof packet, 1));
  mock_udp_feed(0, "10.0.0.2", 4000, (uint8_t[]){0, 0}, 2);
  run_until(60);
  CHECK(shows((uint8_t[]){0, 0}, 2, 2));
}

/* Both directions in the same step of the program. */
static void check_both(void) {
  mock_ble_write(COMMAND, (uint8_t[]){1, 2}, 2);
  mock_udp_feed(0, "10.0.0.2", 4000, (uint8_t[]){3, 4, 5}, 3);
  run_until(70);
  CHECK_SENT(mock.udp[0].tx, 1, 2);
  CHECK(shows((uint8_t[]){3, 4, 5}, 3, 3));
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  check_boot();
  check_ble_to_udp();
  check_udp_to_ble();
  check_both();
  return 0;
}
