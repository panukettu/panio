/* How much of the heap the writes and copies of a long characteristic take, for radios.test.ts. */
#include "stash.h"

enum { BIG, COPY, MAX_BYTES = 244 };

static uint8_t value[MAX_BYTES];

static size_t used_after(uint8_t id, uint16_t len) {
  mock_ble_write(id, value, len);
  run_until(mock.now_ms + 1);
  return panio_heap_used();
}

int main(void) {
  mock_reset(0);
  for (uint8_t i = 0; i < MAX_BYTES; i++) value[i] = (uint8_t)(i + 1);
  panio_app_init();
  run_until(1);
  mock_ble_link(true);
  size_t empty = sizeof(panio_array_u8_t);
  CHECK(used_after(BIG, 0) == empty);
  CHECK(used_after(COPY, 1) == empty);
  CHECK_LOG("write [];copy [];");
  CHECK(used_after(BIG, 3) == empty + 3);
  CHECK(used_after(COPY, 1) == empty + 3);
  CHECK_LOG("write [1,2,3];copy [1,2,3];");
  CHECK(panio_heap_peak() < MAX_BYTES);
  CHECK(used_after(BIG, MAX_BYTES) == empty + MAX_BYTES);
  CHECK(used_after(COPY, 1) == empty + MAX_BYTES);
  CHECK(used_after(BIG, 0) == empty);
  CHECK(used_after(COPY, 1) == empty);
  return 0;
}
