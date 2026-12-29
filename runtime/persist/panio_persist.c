#include "panio_persist.h"

#define FORMAT 0x3150u
enum { HEADER, SEQUENCE, CHECKSUM, FIRST_FIELD };

static struct {
  panio_rt_t *rt;
  uint32_t *record;
  uint32_t deadline, limit; /* when to save, and the latest that changes can put that off to */
  uint16_t words, slot;
  uint8_t task;
  bool pending, changed, writing, failed;
} store;

/* deepSleep can also run on core 1. Leave interrupts enabled for the flash lockout. */
#if PANIO_CORES > 1
static _Atomic uint8_t busy;
static void lock(void) { while (atomic_exchange(&busy, 1)) {} }
static void unlock(void) { busy = 0; }
#else
static void lock(void) {}
static void unlock(void) {}
#endif

static uint32_t checksum(const uint32_t *data, uint16_t words, bool stored) {
  uint32_t crc = UINT32_MAX;
  for (uint16_t i = 0; i < words; i++) {
    if (i == CHECKSUM) continue;
    crc ^= stored ? panio_hal_persist_word(data, i) : data[i];
    for (uint8_t bit = 0; bit < 32; bit++) {
      crc = (crc >> 1) ^ ((crc & 1) ? UINT32_C(0xedb88320) : 0);
    }
  }
  return ~crc;
}

void panio_persist_put(uint16_t index, uint32_t key, uint32_t value) {
  uint32_t *field = &store.record[FIRST_FIELD + 2 * index];
  field[0] = key;
  store.changed |= field[1] != value;
  field[1] = value;
}

uint32_t panio_persist_get(uint16_t index) {
  return store.record[FIRST_FIELD + 2 * index + 1];
}

static void capture(void) {
  store.changed = store.failed;
  panio_persist_capture();
}

void panio_persist_consider(uint16_t slot, const uint32_t *data, uint16_t available) {
  if (available < FIRST_FIELD * 4) return;
  uint32_t header = panio_hal_persist_word(data, HEADER);
  uint16_t words = header >> 16;
  if ((uint16_t)header != FORMAT || words < FIRST_FIELD || words > available / 4 ||
      (words - FIRST_FIELD) % 2) return;
  uint32_t sequence = panio_hal_persist_word(data, SEQUENCE);
  if (store.slot != PANIO_PERSIST_NONE && (int32_t)(sequence - store.record[SEQUENCE]) <= 0) return;
  if (checksum(data, words, true) != panio_hal_persist_word(data, CHECKSUM)) return;

  /* Start from the app's defaults for every candidate, even if an older record matched. */
  capture();
  store.slot = slot;
  store.record[SEQUENCE] = sequence;
  for (uint16_t i = FIRST_FIELD; i < words; i += 2) {
    uint32_t key = panio_hal_persist_word(data, i);
    for (uint16_t j = FIRST_FIELD; j < store.words; j += 2) {
      if (store.record[j] != key) continue;
      store.record[j + 1] = panio_hal_persist_word(data, i + 1);
      break;
    }
  }
}

static void begin_save(void) {
  store.pending = false;
  capture();
  if (!store.changed) return;
  store.record[SEQUENCE]++;
  store.record[CHECKSUM] = checksum(store.record, store.words, false);
  store.writing = true;
}

static void write_more(void) {
  uint16_t slot = panio_hal_persist_write(store.slot, store.record, store.words * 4);
  if (slot == PANIO_PERSIST_BUSY) return;
  store.writing = false;
  store.failed = slot == PANIO_PERSIST_NONE;
  if (store.failed) PANIO_LOG_LIT("panio: persist write failed");
  else store.slot = slot;
}

static panio_poll_t poll_save(void *frame, const panio_ctx_t *ctx) {
  (void)frame;
  lock();
  uint32_t now = panio_hal_now_ms();
  if (!store.writing && store.pending && (int32_t)(now - store.deadline) >= 0) begin_save();
  if (store.writing) write_more();
  if (store.writing || store.pending) {
    uint32_t delay = store.writing ? 1 : store.deadline - now;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, delay);
  }
  unlock();
  return PANIO_POLL_PENDING;
}

void panio_persist_load(panio_rt_t *rt, uint32_t *buffer, uint16_t fields) {
  store.rt = rt;
  store.record = buffer;
  store.words = FIRST_FIELD + fields * 2;
  store.slot = PANIO_PERSIST_NONE;
  store.pending = store.writing = false;
  buffer[HEADER] = ((uint32_t)store.words << 16) | FORMAT;
  buffer[SEQUENCE] = 0;
  capture();
  panio_hal_persist_scan();
  store.task = panio_rt_spawn(rt, poll_save, NULL);
}

/* The task looks at the deadline again when it wakes, so that later changes need not wake it. */
void panio_persist_touch(uint32_t debounce_ms, uint32_t limit_ms) {
  lock();
  uint32_t now = panio_hal_now_ms();
  if (!store.pending) {
    store.limit = now + limit_ms;
    store.pending = true;
    panio_rt_wake_task(store.rt, store.task);
  }
  store.deadline = now + debounce_ms;
  if ((int32_t)(store.limit - store.deadline) < 0) store.deadline = store.limit;
  unlock();
}

void panio_persist_flush(void) {
  lock();
  while (store.writing) write_more();
  if (store.pending) begin_save();
  while (store.writing) write_more();
  unlock();
}
