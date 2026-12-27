#include "panio_heap.h"

#include <string.h>

/* Even payload sizes leave bit zero free, including on byte-aligned AVR. */
#define FREE_BIT ((size_t)1)
#define ROUND_MASK ((_Alignof(max_align_t) - 1) | FREE_BIT)
#define MIN_BLOCK (sizeof(block_t) + ROUND_MASK + 1)
#define MAX_CAP 32767u

/* Fields are copied to and from the caller's bytes, because aliasing those would be undefined. */
typedef struct {
  _Alignas(max_align_t) size_t size;
  uint16_t rc;
} block_t;

/* Lets targets without unaligned access copy whole words. */
#define ALIGNED(block) ((uint8_t *)__builtin_assume_aligned(block, _Alignof(block_t)))

static uint8_t *first, *end;
static size_t capacity, used, peak;

size_t panio_heap_capacity(void) { return capacity; }
size_t panio_heap_used(void) { return used; }
size_t panio_heap_peak(void) { return peak; }

#if SIZE_MAX < UINT32_MAX
typedef uint32_t request_t;
#define FILE_CHARS 24
#else
typedef size_t request_t;
#define FILE_CHARS 32
#endif

#define DECIMAL_CHARS(type) (sizeof(type) * 5 / 2)
#define FAULT_CHARS                                                               \
  (sizeof "panio: out of heap at :65535 (need B, used /B, peak B)" + FILE_CHARS + \
   DECIMAL_CHARS(request_t) + 3 * DECIMAL_CHARS(size_t))

static const char out_of_heap[] PANIO_PROGMEM = "panio: out of heap at ";
static const char rc_overflow[] PANIO_PROGMEM = "panio: heap refcount overflow at ";
static const char length_limit[] PANIO_PROGMEM = "panio: array length limit exceeded at ";

static char *decimal(char *out, request_t value) {
  ++out;
  for (request_t rest = value; rest >= 10; rest /= 10) ++out;
  char *digit = out;
  do {
    *--digit = (char)('0' + value % 10);
    value /= 10;
  } while (value);
  return out;
}

static char *text(char *out, const char *src) {
  for (char c; (c = (char)PANIO_READ_U8(src)) != '\0'; ++src) {
    *out++ = c;
  }
  return out;
}

/* need is the requested bytes, or 0 when the fault is not about memory. */
static _Noreturn void fault(const char *reason, const char *file, uint16_t line, request_t need) {
  static const char requested[] PANIO_PROGMEM = " (need ";
  static const char usage[] PANIO_PROGMEM = "B, used ";
  static const char high[] PANIO_PROGMEM = "B, peak ";
  static const char close[] PANIO_PROGMEM = "B)";
  char buf[FAULT_CHARS];
  char *out = text(buf, reason);
  if (file) {
    size_t len = 0;
    while (PANIO_READ_U8(file + len)) ++len;
    if (len > FILE_CHARS) file += len - FILE_CHARS;
    out = text(out, file);
  }
  *out++ = ':';
  out = decimal(out, line);
  if (need) {
    out = decimal(text(out, requested), need);
    out = decimal(text(out, usage), used);
    *out++ = '/';
    out = decimal(out, capacity);
    out = decimal(text(out, high), peak);
    out = text(out, close);
  }
  *out = '\0';
  panio_hal_uart_log(buf);
  panio_hal_reset();
}

static size_t size_bits(const uint8_t *block) {
  size_t size;
  memcpy(&size, ALIGNED(block), sizeof size);
  return size;
}

static void set_size(uint8_t *block, size_t size) { memcpy(ALIGNED(block), &size, sizeof size); }

static void set_rc(uint8_t *block, uint16_t rc) {
  memcpy(ALIGNED(block) + offsetof(block_t, rc), &rc, sizeof rc);
}

static uint8_t *block_of(const void *ptr) { return (uint8_t *)ptr - sizeof(block_t); }

static bool is_free(const uint8_t *block) { return size_bits(block) & FREE_BIT; }

static size_t payload(const uint8_t *block) { return size_bits(block) & ~FREE_BIT; }

static uint8_t *next_block(uint8_t *block) {
  uint8_t *next = block + sizeof(block_t) + payload(block);
  return next == end ? NULL : next;
}

void panio_heap_init(void *region, size_t bytes) {
  first = NULL;
  capacity = used = peak = 0;
  size_t pad = -(uintptr_t)region & (_Alignof(max_align_t) - 1);
  if (bytes < pad + MIN_BLOCK) return;
  first = (uint8_t *)region + pad;
  capacity = (bytes - pad - sizeof(block_t)) & ~ROUND_MASK;
  set_size(first, capacity | FREE_BIT);
  end = first + sizeof(block_t) + capacity;
}

static size_t combined_size(uint8_t *block) {
  uint8_t *next = next_block(block);
  size_t size = payload(block);
  if (next && is_free(next)) size += sizeof(block_t) + payload(next);
  return size;
}

/* Called only after bytes is known to fit, so rounding cannot overflow. */
static void *claim(uint8_t *block, size_t available, size_t bytes) {
  size_t size = (bytes + ROUND_MASK) & ~ROUND_MASK;
  uint8_t *data = block + sizeof(block_t);
  if (available - size >= MIN_BLOCK) {
    set_size(data + size, (available - size - sizeof(block_t)) | FREE_BIT);
  } else {
    size = available;
  }
  set_size(block, size);
  used += size;
  if (peak < used) peak = used;
  return data;
}

void *panio_heap_try_alloc(size_t bytes) {
  if (bytes == 0) return NULL;
  for (uint8_t *block = first; block; block = next_block(block)) {
    if (is_free(block) && payload(block) >= bytes) {
      set_rc(block, 1);
      return claim(block, payload(block), bytes);
    }
  }
  return NULL;
}

void *panio_heap_alloc(size_t bytes, const char *file, uint16_t line) {
  void *data = panio_heap_try_alloc(bytes);
  if (!data && bytes) fault(out_of_heap, file, line, bytes);
  return data;
}

void panio_heap_free(void *ptr) {
  if (!ptr) return;
  uint8_t *block = block_of(ptr);
  if (is_free(block)) return;
  uint8_t *prev = NULL;
  uint8_t *it = first;
  while (it != NULL && it != block) {
    prev = it;
    it = next_block(it);
  }
  if (!it) return;
  used -= payload(block);
  size_t size = combined_size(block);
  set_size(block, size | FREE_BIT);
  set_rc(block, 0);
  if (prev && is_free(prev)) set_size(prev, size_bits(prev) + sizeof(block_t) + size);
}

static void *try_realloc(void *ptr, size_t new_bytes) {
  if (!ptr) return panio_heap_try_alloc(new_bytes);
  uint8_t *block = block_of(ptr);
  size_t available = combined_size(block);
  if (new_bytes <= available) {
    used -= payload(block);
    return claim(block, available, new_bytes);
  }

  void *moved = panio_heap_try_alloc(new_bytes);
  if (!moved) return NULL;
  memcpy(moved, ptr, payload(block));
  set_rc(block_of(moved), panio_heap_rc(ptr));
  panio_heap_free(ptr);
  return moved;
}

void *panio_heap_realloc(void *ptr, size_t new_bytes, const char *file, uint16_t line) {
  if (!new_bytes) {
    panio_heap_free(ptr);
    return NULL;
  }
  void *data = try_realloc(ptr, new_bytes);
  if (!data) fault(out_of_heap, file, line, new_bytes);
  return data;
}

uint16_t panio_heap_rc(const void *ptr) {
  if (!ptr) return 0;
  uint16_t rc;
  memcpy(&rc, ALIGNED(block_of(ptr)) + offsetof(block_t, rc), sizeof rc);
  return rc;
}

void panio_heap_retain(void *ptr, const char *file, uint16_t line) {
  if (!ptr) return;
  uint16_t rc = panio_heap_rc(ptr);
  if (rc == UINT16_MAX) fault(rc_overflow, file, line, 0);
  set_rc(block_of(ptr), rc + 1);
}

bool panio_heap_dec(void *ptr) {
  uint16_t rc = panio_heap_rc(ptr);
  if (rc == 0) return false;
  set_rc(block_of(ptr), rc - 1);
  return rc == 1;
}

bool panio_heap_release(void *ptr) {
  if (!panio_heap_dec(ptr)) return false;
  panio_heap_free(ptr);
  return true;
}

static uint16_t next_cap(uint16_t current_cap, uint16_t needed) {
  uint16_t step = current_cap / 4u;
  if (step < 4u) step = 4u;
  uint32_t grown = (uint32_t)current_cap + step;
  if (grown < needed) grown = needed;
  if (grown > MAX_CAP) grown = MAX_CAP;
  return (uint16_t)grown;
}

uint16_t panio_heap_next_cap(uint16_t current_cap, uint16_t needed, const char *file, uint16_t line) {
  if (needed > MAX_CAP) fault(length_limit, file, line, 0);
  return next_cap(current_cap, needed);
}

/* The largest size that try_realloc(ptr, ...) can return right now. */
static size_t largest_fit(void *ptr) {
  size_t fit = ptr ? combined_size(block_of(ptr)) : 0;
  for (uint8_t *block = first; block; block = next_block(block)) {
    if (is_free(block) && payload(block) > fit) fit = payload(block);
  }
  return fit;
}

static request_t array_bytes(uint16_t count, size_t elem_size) {
#if SIZE_MAX >= UINT32_MAX
  if (elem_size > SIZE_MAX / count) return SIZE_MAX;
#endif
  return (request_t)count * elem_size;
}

void *panio_heap_try_grow_array(void *data, uint16_t *cap_io, uint16_t needed, size_t elem_size) {
  if (needed > MAX_CAP) return NULL;
  uint16_t cap = next_cap(*cap_io, needed);
  if (elem_size) {
    size_t max_fit = largest_fit(data) / elem_size;
    if (max_fit < needed) return NULL;
    if (cap > max_fit) cap = (uint16_t)max_fit;
    data = try_realloc(data, cap * elem_size);
  }
  *cap_io = cap;
  return data;
}

void *panio_heap_grow_array(void *data, uint16_t *cap_io, uint16_t needed, size_t elem_size,
                            const char *file, uint16_t line) {
  void *grown = panio_heap_try_grow_array(data, cap_io, needed, elem_size);
  if (needed <= *cap_io) return grown;
  if (needed > MAX_CAP) fault(length_limit, file, line, 0);
  fault(out_of_heap, file, line, array_bytes(needed, elem_size));
}
