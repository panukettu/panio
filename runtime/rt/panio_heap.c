#include "panio_heap.h"

#include <string.h>

/* Even payload sizes leave bit zero free, including on byte-aligned AVR. */
#define FREE_BIT ((size_t)1)
#define ROUND_MASK ((_Alignof(max_align_t) - 1) | FREE_BIT)
#define MIN_BLOCK (sizeof(block_t) + ROUND_MASK + 1)
#define MAX_CAP 32767u

typedef struct {
  _Alignas(max_align_t) size_t size;
  uint16_t rc;
} block_t;

static block_t *first;
static uint8_t *end;
static size_t capacity, used, peak;

size_t panio_heap_capacity(void) { return capacity; }
size_t panio_heap_used(void) { return used; }
size_t panio_heap_peak(void) { return peak; }

#if SIZE_MAX < UINT32_MAX
typedef uint32_t request_t;
#else
typedef size_t request_t;
#endif

#define DECIMAL_CHARS(type) (3 * sizeof(type))

static char *decimal(char *out, request_t value) {
  char digits[DECIMAL_CHARS(request_t)];
  uint8_t count = 0;
  do {
    digits[count++] = (char)('0' + value % 10);
    value /= 10;
  } while (value);
  while (count) *out++ = digits[--count];
  return out;
}

static char *text(char *out, const char *src) {
  for (char c; (c = (char)PANIO_READ_U8(src)) != '\0'; ++src) {
    *out++ = c;
  }
  return out;
}

static _Noreturn void fault(const char *file, uint16_t line, request_t bytes) {
  static const char prefix[] PANIO_PROGMEM = "panio: out of heap at ";
  static const char need[] PANIO_PROGMEM = " (need ";
  static const char usage[] PANIO_PROGMEM = "B, used ";
  static const char high[] PANIO_PROGMEM = "B, peak ";
  enum { FILE_CHARS = 40 };
  char buf[sizeof prefix + FILE_CHARS + sizeof ":65535/B)" + sizeof need + sizeof usage +
           sizeof high + DECIMAL_CHARS(request_t) + 3 * DECIMAL_CHARS(size_t)];
  char *out = text(buf, prefix);
  if (file) {
    size_t len = 0;
    while (PANIO_READ_U8(file + len)) ++len;
    if (len > FILE_CHARS) file += len - FILE_CHARS;
    out = text(out, file);
  }
  *out++ = ':';
  out = decimal(out, line);
  out = text(out, need);
  out = decimal(out, bytes);
  out = text(out, usage);
  out = decimal(out, used);
  *out++ = '/';
  out = decimal(out, capacity);
  out = text(out, high);
  out = decimal(out, peak);
  *out++ = 'B';
  *out++ = ')';
  *out = '\0';
  panio_hal_uart_log(buf);
  panio_hal_reset();
}

void panio_heap_init(void *region, size_t bytes) {
  first = NULL;
  capacity = used = peak = 0;
  size_t pad = -(uintptr_t)region & (_Alignof(max_align_t) - 1);
  if (bytes < pad + MIN_BLOCK) return;
  first = (block_t *)((uint8_t *)region + pad);
  capacity = (bytes - pad - sizeof(block_t)) & ~ROUND_MASK;
  first->size = capacity | FREE_BIT;
  end = (uint8_t *)(first + 1) + capacity;
}

static block_t *header(void *ptr) { return (block_t *)ptr - 1; }

static size_t payload(const block_t *block) { return block->size & ~FREE_BIT; }

static block_t *next_block(block_t *block) {
  uint8_t *next = (uint8_t *)(block + 1) + payload(block);
  return next == end ? NULL : (block_t *)next;
}

static size_t combined_size(block_t *block) {
  block_t *next = next_block(block);
  size_t size = payload(block);
  if (next && (next->size & FREE_BIT)) size += sizeof(block_t) + payload(next);
  return size;
}

/* Called only after bytes is known to fit, so rounding cannot overflow. */
static void *claim(block_t *block, size_t available, size_t bytes) {
  size_t size = (bytes + ROUND_MASK) & ~ROUND_MASK;
  if (available - size >= MIN_BLOCK) {
    block_t *tail = (block_t *)((uint8_t *)(block + 1) + size);
    tail->size = (available - size - sizeof(block_t)) | FREE_BIT;
  } else {
    size = available;
  }
  block->size = size;
  used += size;
  if (peak < used) peak = used;
  return block + 1;
}

void *panio_heap_alloc(size_t bytes, const char *file, uint16_t line) {
  if (bytes == 0) return NULL;
  for (block_t *block = first; block; block = next_block(block)) {
    if ((block->size & FREE_BIT) && payload(block) >= bytes) {
      block->rc = 1;
      return claim(block, payload(block), bytes);
    }
  }
  fault(file, line, bytes);
}

void panio_heap_free(void *ptr) {
  if (!ptr) return;
  block_t *block = header(ptr);
  used -= block->size;
  block->size = combined_size(block) | FREE_BIT;
  block_t *prev = NULL;
  for (block_t *it = first; it != block; it = next_block(it)) prev = it;
  if (prev && (prev->size & FREE_BIT)) prev->size += sizeof(block_t) + payload(block);
}

void *panio_heap_realloc(void *ptr, size_t new_bytes, const char *file, uint16_t line) {
  if (!ptr) return panio_heap_alloc(new_bytes, file, line);
  if (!new_bytes) {
    panio_heap_free(ptr);
    return NULL;
  }
  block_t *block = header(ptr);
  size_t available = combined_size(block);
  if (new_bytes <= available) {
    used -= block->size;
    return claim(block, available, new_bytes);
  }

  void *moved = panio_heap_alloc(new_bytes, file, line);
  memcpy(moved, ptr, block->size);
  header(moved)->rc = block->rc;
  panio_heap_free(ptr);
  return moved;
}

uint16_t panio_heap_rc(const void *ptr) {
  return ptr ? ((const block_t *)ptr - 1)->rc : 0;
}

void panio_heap_retain(void *ptr, const char *file, uint16_t line) {
  if (!ptr) return;
  block_t *block = header(ptr);
  if (block->rc == UINT16_MAX) fault(file, line, UINT16_MAX + 1UL);
  ++block->rc;
}

bool panio_heap_dec(void *ptr) {
  return ptr && --header(ptr)->rc == 0;
}

bool panio_heap_release(void *ptr) {
  if (!panio_heap_dec(ptr)) return false;
  panio_heap_free(ptr);
  return true;
}

uint16_t panio_heap_next_cap(uint16_t current_cap, uint16_t needed, const char *file, uint16_t line) {
  if (needed > MAX_CAP) fault(file, line, needed);
  uint16_t step = current_cap / 4u;
  if (step < 4u) step = 4u;
  uint32_t grown = (uint32_t)current_cap + step;
  if (grown < needed) grown = needed;
  if (grown > MAX_CAP) grown = MAX_CAP;
  return (uint16_t)grown;
}

void *panio_heap_grow_array(void *data, uint16_t *cap_io, uint16_t needed, size_t elem_size,
                            const char *file, uint16_t line) {
  uint16_t cap = panio_heap_next_cap(*cap_io, needed, file, line);
#if SIZE_MAX >= UINT32_MAX
  if (elem_size > UINT32_MAX / cap) fault(file, line, UINT32_MAX);
#endif
  uint32_t bytes = (uint32_t)cap * (uint32_t)elem_size;
  if (bytes > capacity) fault(file, line, bytes);
  void *grown = panio_heap_realloc(data, (size_t)bytes, file, line);
  *cap_io = cap;
  return grown;
}
