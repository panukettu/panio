/* The allocator of panio_heap.h with a malloc for each block, so that ASan sees every use after free. */
#include <assert.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#include "panio_heap.h"

typedef struct {
  _Alignas(max_align_t) size_t bytes;
  uint16_t rc;
} block_t;

static bool is_ready;
static size_t used;
static size_t peak;

static block_t *block_of(const void *ptr) { return (block_t *)(uintptr_t)ptr - 1; }

void panio_heap_init(void *region, size_t bytes) {
  (void)region;
  (void)bytes;
  is_ready = true;
}

void *panio_heap_alloc(size_t bytes, const char *file, uint16_t line) {
  (void)file;
  (void)line;
  assert(is_ready);
  if (bytes == 0) return NULL;
  block_t *block = malloc(sizeof *block + bytes);
  assert(block != NULL);
  *block = (block_t){.bytes = bytes, .rc = 1};
  memset(block + 1, 0xa5, bytes);
  used += bytes;
  if (used > peak) peak = used;
  return block + 1;
}

/* Like the real one, it has no room without a region. */
void *panio_heap_try_alloc(size_t bytes) {
  return is_ready ? panio_heap_alloc(bytes, "", 0) : NULL;
}

void panio_heap_free(void *ptr) {
  if (ptr == NULL) return;
  used -= block_of(ptr)->bytes;
  free(block_of(ptr));
}

void *panio_heap_realloc(void *ptr, size_t bytes, const char *file, uint16_t line) {
  void *moved = panio_heap_alloc(bytes, file, line);
  if (ptr != NULL && moved != NULL) {
    size_t before = block_of(ptr)->bytes;
    memcpy(moved, ptr, bytes < before ? bytes : before);
    block_of(moved)->rc = block_of(ptr)->rc;
  }
  panio_heap_free(ptr);
  return moved;
}

void panio_heap_retain(void *ptr, const char *file, uint16_t line) {
  (void)file;
  (void)line;
  block_of(ptr)->rc++;
}

uint16_t panio_heap_rc(const void *ptr) { return block_of(ptr)->rc; }

bool panio_heap_dec(void *ptr) {
  assert(block_of(ptr)->rc > 0);
  return --block_of(ptr)->rc == 0;
}

bool panio_heap_release(void *ptr) {
  bool is_last = panio_heap_dec(ptr);
  if (is_last) panio_heap_free(ptr);
  return is_last;
}

uint16_t panio_heap_next_cap(uint16_t cap, uint16_t needed, const char *file, uint16_t line) {
  (void)file;
  (void)line;
  return needed > cap ? needed : cap;
}

void *panio_heap_grow_array(void *data, uint16_t *cap, uint16_t needed, size_t size,
                            const char *file, uint16_t line) {
  if (needed <= *cap) return data;
  *cap = needed;
  return panio_heap_realloc(data, needed * size, file, line);
}

size_t panio_heap_used(void) { return used; }

size_t panio_heap_peak(void) { return peak; }

size_t panio_heap_capacity(void) { return SIZE_MAX; }
