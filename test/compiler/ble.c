/* A BLE GATT server with one characteristic of every type on an esp32-c3. */
#include "harness.h"

enum { TEMP, COUNT, LED, MSG, OFFSET, CHARS };

static void check_table(void) {
  const panio_ble_char_def_t *defs = mock.ble.defs;
  CHECK(strcmp(mock.ble.name, "panio") == 0 && mock.ble.char_count == CHARS);
  CHECK(strcmp(defs[TEMP].service_uuid, "181a") == 0 && strcmp(defs[TEMP].uuid, "2a6e") == 0);
  CHECK(defs[TEMP].props == (PANIO_BLE_PROP_READ | PANIO_BLE_PROP_NOTIFY));
  CHECK(strcmp(defs[COUNT].service_uuid, "ff00") == 0 && defs[COUNT].props == PANIO_BLE_PROP_READ);
  CHECK(defs[LED].props == (PANIO_BLE_PROP_READ | PANIO_BLE_PROP_WRITE));
  CHECK(defs[MSG].props == PANIO_BLE_PROP_WRITE);
  CHECK(defs[TEMP].max_len == 4 && defs[LED].max_len == 1 && defs[MSG].max_len == 100);
}

static bool holds(uint8_t id, const void *bytes, uint16_t len) {
  return mock.ble.chars[id].len == len && memcmp(mock.ble.chars[id].bytes, bytes, len) == 0;
}

static void check_values(panio_rt_t *rt) {
  mock_run_for(rt, 5);
  CHECK_LOG("0 0 false 0 [] advertising ");
  CHECK(mock.ble.advertising);
  CHECK(holds(TEMP, (uint8_t[]){0x00, 0x00, 0xC4, 0x41}, 4)); /* 24.5f */
  CHECK(holds(COUNT, (uint8_t[]){0x00, 0x28, 0x6B, 0xEE}, 4));
  CHECK(holds(OFFSET, (uint8_t[]){0xFE, 0xFF, 0xFF, 0xFF}, 4));
  mock_run_for(rt, 10);
  const char *text = "24.5 degrees is a text longer than the 64 bytes that log() can format";
  CHECK(holds(MSG, text, (uint16_t)strlen(text)));
}

static void check_writes(panio_rt_t *rt) {
  mock.log.len = 0;
  mock_ble_link(true);
  mock_ble_write(LED, &(uint8_t){1}, 1);
  mock_ble_write(OFFSET, (uint8_t[]){0x18, 0xFC, 0xFF, 0xFF}, 4);
  mock_run_for(rt, 1);
  CHECK_LOG("up led true true offset -1000 ");
  mock_ble_write(MSG, "stop", 4);
  mock_run_for(rt, 10);
  CHECK_LOG("ack stop later ");
  CHECK(holds(MSG, "ack", 3) && !mock.ble.advertising);
  mock_ble_link(false);
  mock_run_for(rt, 1);
  CHECK_LOG("down ");
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  check_table();
  check_values(panio_app_rt0());
  check_writes(panio_app_rt0());
  return 0;
}
