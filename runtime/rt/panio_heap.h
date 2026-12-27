#ifndef PANIO_HEAP_H
#define PANIO_HEAP_H

#include "panio_hal.h"

/* Core 0 only. The caller owns the region. Reinitializing invalidates all pointers.
 * Pass PANIO_STR("file.ts") for file (PROGMEM on AVR, ordinary C string elsewhere).
 * Faults log the reason, the last 32 bytes of the path (24 on AVR) and the line, then reset. */
void panio_heap_init(void *region, size_t bytes);

/* Allocations start with one reference. Zero bytes returns NULL and frees any prior allocation.
 * A moving realloc preserves rc. The caller must update every pointer to the old allocation. */
void *panio_heap_alloc(size_t bytes, const char *file, uint16_t line);
/* Returns NULL instead of a fault if no free block is large enough. */
void *panio_heap_try_alloc(size_t bytes);
void *panio_heap_realloc(void *ptr, size_t new_bytes, const char *file, uint16_t line);
/* Freeing twice does nothing, unless the memory was allocated again in between. */
void panio_heap_free(void *ptr);

void panio_heap_retain(void *ptr, const char *file, uint16_t line);
uint16_t panio_heap_rc(const void *ptr);
/* Both return true on the last reference. If dec returns true, destroy elements and call free.
 * release frees immediately. Both return false for NULL and when no references are left. */
bool panio_heap_dec(void *ptr);
bool panio_heap_release(void *ptr);

uint16_t panio_heap_next_cap(uint16_t current_cap, uint16_t needed, const char *file, uint16_t line);
/* Grows by a quarter, or by less when only that fits. Faults only if needed elements do not fit.
 * Elements of size 0 take no memory: data is returned as is. */
void *panio_heap_grow_array(void *data, uint16_t *cap_io, uint16_t needed, size_t elem_size,
                            const char *file, uint16_t line);
/* Returns NULL instead of a fault. Then data and its capacity stay as they were. */
void *panio_heap_try_grow_array(void *data, uint16_t *cap_io, uint16_t needed, size_t elem_size);

/* Aligned payload bytes, excluding headers. Capacity is the largest allocation on an empty heap. */
size_t panio_heap_used(void);
size_t panio_heap_peak(void);
size_t panio_heap_capacity(void);

#endif
