/* Characteristics with bytes: snapshots, writes in order, and values that nothing listens to. */
#include "stash.h"

enum { MIDI, KEYS, CONFIG, QUIET, PINGS };

static bool holds(uint8_t id, const void *bytes, uint16_t len) {
  return mock.ble.chars[id].len == len && memcmp(mock.ble.chars[id].bytes, bytes, len) == 0;
}

static void check_table(void) {
  const panio_ble_char_def_t *defs = mock.ble.defs;
  const uint8_t both = PANIO_BLE_PROP_READ | PANIO_BLE_PROP_WRITE;
  CHECK(defs[MIDI].props == (both | PANIO_BLE_PROP_NOTIFY | PANIO_BLE_PROP_WRITE_FIFO));
  CHECK(defs[KEYS].props == (both | PANIO_BLE_PROP_WRITE_FIFO));
  CHECK(defs[CONFIG].props == both && defs[QUIET].props == both);
  CHECK(defs[PINGS].props == (both | PANIO_BLE_PROP_WRITE_FIFO));
  CHECK(defs[MIDI].max_len == 4 && defs[CONFIG].max_len == 20 && defs[QUIET].max_len == 1);
}

static void check_boot(void) {
  run_until(5);
  CHECK_LOG("[] 9,8,7 9 1,2,3,4 5,6 done;");
  CHECK(holds(MIDI, (uint8_t[]){5, 6}, 2) && mock.ble.chars[MIDI].notified == 0);
  CHECK(holds(CONFIG, (uint8_t[]){9, 8, 7}, 3));
}

/* Nothing takes the writes of `config`, so they must not use up the queue of the others. */
static void check_unheard(void) {
  mock_ble_link(true);
  uint8_t value[20] = {0};
  for (uint8_t i = 0; i < 100; i++) {
    value[0] = i;
    mock_ble_write(CONFIG, value, i < 99 ? sizeof value : 1);
    run_until(mock.now_ms + 1);
  }
  mock_ble_write(MIDI, (uint8_t[]){1}, 1);
  run_until(106);
  CHECK_LOG("now 1;");
  run_until(120);
  CHECK_LOG("late 1;kept 1 config 99;");
}

static void check_order(void) {
  mock_ble_write(MIDI, (uint8_t[]){1, 1}, 2);
  mock_ble_write(MIDI, (uint8_t[]){2, 2, 2}, 3);
  mock_ble_write(MIDI, (uint8_t[]){3}, 1);
  mock_ble_write(KEYS, (uint8_t[]){7}, 1);
  mock_ble_write(KEYS, (uint8_t[]){8, 8}, 2);
  mock_ble_write(PINGS, (uint8_t[]){0}, 1);
  mock_ble_write(PINGS, (uint8_t[]){0}, 1);
  run_until(121);
  CHECK_LOG("now 1,1;key 7 1;key 8,8 2;ping;ping;");
  run_until(160);
  CHECK_LOG(
      "late 1,1;kept 1,1 config 99;"
      "now 2,2,2;late 2,2,2;kept 2,2,2 config 99;"
      "now 3;late 3;kept 3 config 99;");
  mock_ble_write(MIDI, (uint8_t[]){4}, 1);
  run_until(180);
  CHECK_LOG("now 4;late 4;kept 4 config 99;");
  CHECK(mock.ble.chars[MIDI].notified == 0);
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  check_table();
  check_boot();
  check_unheard();
  check_order();
  return 0;
}
