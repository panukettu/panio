#ifndef PANIO_PERSIST_H
#define PANIO_PERSIST_H

#include "panio_rt.h"

typedef union { float number; uint32_t bits; } panio_persist_bits_t;

void panio_persist_load(panio_rt_t *rt, uint32_t *buffer, uint16_t fields);
uint32_t panio_persist_get(uint16_t index);
void panio_persist_touch(uint32_t debounce_ms, uint32_t limit_ms);
void panio_persist_flush(void);

/* Generated from the selected fields. Each call to put supplies one typed path and its value.
 * Setters call changed, which calls touch with the delays of the program. */
void panio_persist_changed(void);
void panio_persist_capture(void);
void panio_persist_put(uint16_t index, uint32_t key, uint32_t value);

/* The HAL offers each possible record at boot. Only the newest valid slot is protected. */
#define PANIO_PERSIST_NONE UINT16_MAX
#define PANIO_PERSIST_BUSY (UINT16_MAX - 1)
void panio_hal_persist_scan(void);
void panio_persist_consider(uint16_t slot, const uint32_t *data, uint16_t available);
uint32_t panio_hal_persist_word(const uint32_t *data, uint16_t index);
uint16_t panio_hal_persist_write(uint16_t previous, const uint32_t *data, uint16_t bytes);

#endif
