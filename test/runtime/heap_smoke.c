#include "panio_heap.h"
#include "mock_hal.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

#define ALIGN _Alignof(max_align_t)
#define HERE PANIO_STR("arrays.ts"), 1234
#define EXPECT_FAULT(call)                        \
  do {                                            \
    jmp_buf reset;                                \
    mock_reset(0);                                \
    mock.reset_jmp = &reset;                      \
    if (setjmp(reset) == 0) {                     \
      call;                                       \
      assert(0 && "expected a reset");            \
    }                                             \
    mock.reset_jmp = NULL;                        \
    assert(mock.reset && mock.log.len > 0);       \
    assert(mock.log.len < sizeof mock.log.bytes); \
    mock.log.bytes[mock.log.len] = 0;             \
  } while (0)
#define EXPECT_FAULT_LOG(call, message)                         \
  do {                                                          \
    EXPECT_FAULT(call);                                         \
    assert(strcmp((char *)mock.log.bytes, "panio: " message) == 0); \
  } while (0)

static _Alignas(max_align_t) uint8_t region[128 * 1024];

static void check_empty(void) {
  assert(panio_heap_used() == 0);
  size_t capacity = panio_heap_capacity();
  void *all = panio_heap_alloc(capacity, HERE);
  assert(all != NULL && panio_heap_used() == capacity);
  memset(all, 0x5a, capacity);
  assert(panio_heap_release(all));
  assert(panio_heap_used() == 0);
}

static void init_and_alignment(void) {
  panio_heap_init(region + 1, 1);
  assert(panio_heap_capacity() == 0);
  assert(panio_heap_alloc(0, HERE) == NULL);
  panio_heap_free(NULL);
  panio_heap_retain(NULL, HERE);
  assert(!panio_heap_dec(NULL) && !panio_heap_release(NULL) && panio_heap_rc(NULL) == 0);
  EXPECT_FAULT_LOG(panio_heap_alloc(1, HERE),
                   "out of heap at arrays.ts:1234 (need 1B, used 0/0B, peak 0B)");

  panio_heap_init(region, sizeof region);
  size_t full = panio_heap_capacity();
  assert(full > UINT16_MAX && full % ALIGN == 0);
  region[0] = region[sizeof region - 1] = 0xaa;
  panio_heap_init(region + 1, sizeof region - 2);
  assert(panio_heap_capacity() == full - 2 * ALIGN);
  uint8_t *a = panio_heap_realloc(NULL, 3, HERE);
  uint8_t *b = panio_heap_alloc(70001, HERE);
  assert((uintptr_t)a % ALIGN == 0 && (uintptr_t)b % ALIGN == 0);
  memset(b, 1, 70001);
  assert(panio_heap_used() >= 70004);
  assert(panio_heap_realloc(a, 0, HERE) == NULL);
  panio_heap_free(b);
  check_empty();
  assert(region[0] == 0xaa && region[sizeof region - 1] == 0xaa);
}

static void resize_and_coalesce(void) {
  panio_heap_init(region, 512);
  assert(panio_heap_used() == 0 && panio_heap_peak() == 0);
  uint8_t *a = panio_heap_alloc(32, HERE);
  void *b = panio_heap_alloc(64, HERE);
  uint8_t *guard = panio_heap_alloc(16, HERE);
  memset(a, 0x55, 32);
  *guard = 99;
  panio_heap_free(b);
  assert(panio_heap_realloc(a, 48, HERE) == a);
  size_t combined = (size_t)(guard - a) - (512 - panio_heap_capacity());
  assert(panio_heap_realloc(a, combined - ALIGN, HERE) == a);
  assert(panio_heap_used() == combined + 16);
  assert(panio_heap_realloc(a, 32, HERE) == a);
  assert(panio_heap_used() == 48);

  panio_heap_retain(a, HERE);
  uint8_t *moved = panio_heap_realloc(a, 192, HERE);
  assert(moved != a && panio_heap_rc(moved) == 2);
  for (size_t i = 0; i < 32; ++i) assert(moved[i] == 0x55);
  assert(*guard == 99);
  assert(!panio_heap_release(moved));
  assert(panio_heap_release(moved));
  panio_heap_free(guard);
  check_empty();
}

static void reference_counts(void) {
  panio_heap_init(region, 512);
  uint8_t *p = panio_heap_alloc(32, HERE);
  assert(panio_heap_rc(p) == 1);
  panio_heap_retain(p, HERE);
  assert(!panio_heap_dec(p) && panio_heap_rc(p) == 1);
  *p = 42;
  assert(panio_heap_dec(p));
  assert(!panio_heap_dec(p) && !panio_heap_release(p));
  assert(panio_heap_rc(p) == 0 && panio_heap_used() == 32 && *p == 42);
  panio_heap_free(p);

  p = panio_heap_alloc(32, HERE);
  for (unsigned i = 1; i < UINT16_MAX; ++i) panio_heap_retain(p, HERE);
  EXPECT_FAULT_LOG(panio_heap_retain(p, HERE), "heap refcount overflow at arrays.ts:1234");
  assert(panio_heap_rc(p) == UINT16_MAX);
  panio_heap_free(p);
  check_empty();
}

static void double_free(void) {
  panio_heap_init(region, 512);
  uint8_t *a = panio_heap_alloc(32, HERE);
  uint8_t *b = panio_heap_alloc(32, HERE);
  uint8_t *guard = panio_heap_alloc(16, HERE);
  assert(panio_heap_release(b) && !panio_heap_release(b));
  panio_heap_free(b);
  assert(panio_heap_used() == 48);
  panio_heap_free(a);
  panio_heap_free(b);
  panio_heap_free(a);
  assert(panio_heap_used() == 16);

  size_t merged = (size_t)(guard - a) - (512 - panio_heap_capacity());
  uint8_t *reused = panio_heap_alloc(merged, HERE);
  assert(reused == a);
  memset(reused, 0x5a, merged);
  panio_heap_free(b);
  assert(panio_heap_used() == merged + 16);
  for (size_t i = 0; i < merged; ++i) assert(reused[i] == 0x5a);
  panio_heap_free(reused);
  panio_heap_free(guard);
  check_empty();
}

static void array_growth(void) {
  panio_heap_init(region, 1024);
  uint16_t cap = 0;
  uint32_t *data = NULL;
  const uint16_t curve[] = {4, 8, 12, 16, 20, 25, 31, 38};
  for (size_t i = 0; i < sizeof curve / sizeof *curve; ++i) {
    data = panio_heap_grow_array(data, &cap, cap + 1, sizeof *data, HERE);
    assert(cap == curve[i]);
    if (i > 0) assert(data[curve[i - 1] - 1] == i);
    data[cap - 1] = (uint32_t)i + 1;
  }
  data = panio_heap_grow_array(data, &cap, 100, sizeof *data, HERE);
  assert(cap == 100 && data[37] == 8);
  assert(panio_heap_next_cap(30000, 30001, HERE) == 32767);
  EXPECT_FAULT_LOG(panio_heap_grow_array(data, &cap, 32768, 1, HERE),
                   "array length limit exceeded at arrays.ts:1234");
  assert(cap == 100);
  EXPECT_FAULT(panio_heap_grow_array(data, &cap, 8192, 8, HERE));
  assert(cap == 100 && strstr((char *)mock.log.bytes, "need 65536B"));
  EXPECT_FAULT(panio_heap_grow_array(data, &cap, 8192, SIZE_MAX / 8192 + 1, HERE));
  assert(cap == 100 && data[37] == 8);

  size_t used = panio_heap_used();
  uint16_t empty_cap = 0;
  assert(panio_heap_grow_array(data, &empty_cap, 5, 0, HERE) == data);
  assert(empty_cap == 5 && panio_heap_used() == used && data[37] == 8);
  panio_heap_free(data);
  check_empty();
}

static void array_growth_on_a_tight_heap(void) {
  panio_heap_init(region, 512);
  size_t capacity = panio_heap_capacity();
  uint16_t cap = 0;
  uint32_t *data = panio_heap_grow_array(NULL, &cap, 104, sizeof *data, HERE);
  data[103] = 7;
  assert(cap == 104 && 130 * sizeof *data > capacity);
  assert(panio_heap_grow_array(data, &cap, 105, sizeof *data, HERE) == data);
  assert(cap == capacity / sizeof *data && data[103] == 7);
  EXPECT_FAULT(panio_heap_grow_array(data, &cap, cap + 1, sizeof *data, HERE));
  assert(strstr((char *)mock.log.bytes, "out of heap at arrays.ts:1234 (need "));
  assert(cap == capacity / sizeof *data && data[103] == 7);
  panio_heap_free(data);

  cap = 0;
  data = panio_heap_grow_array(NULL, &cap, 52, sizeof *data, HERE);
  data[51] = 8;
  void *guard = panio_heap_alloc(16, HERE);
  size_t free_bytes = capacity - 2 * (512 - capacity) - panio_heap_used();
  assert(free_bytes >= 53 * sizeof *data && free_bytes < 65 * sizeof *data);
  uint32_t *moved = panio_heap_grow_array(data, &cap, 53, sizeof *data, HERE);
  assert(moved != data && cap == free_bytes / sizeof *data && moved[51] == 8);
  panio_heap_free(moved);
  panio_heap_free(guard);
  check_empty();
}

static void exhausted(void) {
  panio_heap_init(region, 512);
  void *a = panio_heap_alloc(64, HERE);
  void *b = panio_heap_alloc(128, HERE);
  panio_heap_free(b);
  assert(panio_heap_peak() == 192);
  EXPECT_FAULT(panio_heap_realloc(a, 500, HERE));
  size_t capacity = 0, peak = 0;
  assert(sscanf((char *)mock.log.bytes,
                "panio: out of heap at arrays.ts:1234 (need 500B, used 64/%zuB, peak %zuB)",
                &capacity, &peak) == 2);
  assert(capacity == panio_heap_capacity() && peak == 192);
  const char *path = "project/src/modules/long/path/to/the/source/arrays.ts";
  EXPECT_FAULT(panio_heap_alloc(SIZE_MAX, path, UINT16_MAX));
  const char *location = strstr((char *)mock.log.bytes, "arrays.ts:65535 (need ");
  size_t need = 0;
  assert(location && sscanf(location, "arrays.ts:65535 (need %zuB", &need) == 1);
  assert(need == SIZE_MAX);
  assert(panio_heap_used() == 64 && panio_heap_peak() == 192);
  panio_heap_free(a);
  check_empty();
}

typedef struct {
  uint8_t *ptr;
  size_t len;
  uint16_t refs;
} slot_t;

static uint32_t random_value(void) {
  static uint32_t state = 0x9e3779b9;
  state ^= state << 13;
  state ^= state >> 17;
  state ^= state << 5;
  return state;
}

static void check_bytes(const slot_t *slot, size_t count, uint8_t tag) {
  for (size_t i = 0; i < count; ++i) assert(slot->ptr[i] == (uint8_t)(tag + i));
}

static void stress(void) {
  panio_heap_init(region, 16384);
  slot_t slots[32] = {0};
  for (unsigned step = 0; step < 30000; ++step) {
    uint8_t index = random_value() % 32;
    slot_t *slot = &slots[index];
    check_bytes(slot, slot->len, index);
    uint32_t op = random_value() % 6;
    if (slot->ptr && op == 0) {
      panio_heap_retain(slot->ptr, HERE);
      ++slot->refs;
    } else if (slot->ptr && op <= 2) {
      bool freed = panio_heap_release(slot->ptr);
      --slot->refs;
      assert(freed == (slot->refs == 0));
      if (freed) *slot = (slot_t){0};
    } else {
      size_t len = random_value() % 256 + 1;
      slot->ptr = panio_heap_realloc(slot->ptr, len, HERE);
      assert((uintptr_t)slot->ptr % ALIGN == 0);
      if (slot->refs == 0) slot->refs = 1;
      check_bytes(slot, len < slot->len ? len : slot->len, index);
      for (size_t i = slot->len; i < len; ++i) slot->ptr[i] = (uint8_t)(index + i);
      slot->len = len;
    }
    assert(panio_heap_rc(slot->ptr) == slot->refs);
    assert(panio_heap_used() <= panio_heap_peak() && panio_heap_peak() <= panio_heap_capacity());
  }
  for (size_t i = 0; i < 32; ++i) {
    check_bytes(&slots[i], slots[i].len, (uint8_t)i);
    for (uint16_t refs = slots[i].refs; refs > 0; --refs)
      assert(panio_heap_release(slots[i].ptr) == (refs == 1));
  }
  check_empty();
}

int main(void) {
  init_and_alignment();
  resize_and_coalesce();
  reference_counts();
  double_free();
  array_growth();
  array_growth_on_a_tight_heap();
  exhausted();
  stress();
  puts("PASS heap");
  return 0;
}
