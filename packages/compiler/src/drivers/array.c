/* @snippet panio_fault */
/* An array that is too small is a bug in the length analysis, so the device starts over. Inlined, the
 * text would take stack from every push. */
__attribute__((noinline)) static _Noreturn void panio_fault(const char *file, uint32_t line) {
  char chars[128];
  panio_text_t text;
  panio_text_begin(&text, chars, sizeof chars);
  panio_text_flash(&text, PANIO_STR("panio: array capacity exceeded at "));
  panio_text_flash(&text, file);
  panio_text_char(&text, ':');
  panio_text_u32(&text, line);
  panio_hal_uart_log(chars);
  panio_hal_reset();
}

/* @snippet panio_arr_grow */
/* Makes room for count elements at the end and returns the index of the first one. */
static uint16_t panio_arr_grow(uint16_t *length, uint16_t capacity, uint16_t count,
                               const char *file, uint32_t line) {
  uint16_t at = *length;
  if (count > capacity - at) panio_fault(file, line);
  *length = (uint16_t)(at + count);
  return at;
}

/* @snippet panio_ring_at */
/* The slot of an element. An array has at most 32767 of them, so the sum fits. */
static inline uint16_t panio_ring_at(uint16_t head, uint16_t index, uint16_t capacity) {
  uint16_t slot = (uint16_t)(head + index);
  return slot >= capacity ? (uint16_t)(slot - capacity) : slot;
}

/* @snippet panio_arr_mark */
static void panio_arr_mark(uint8_t watch) {
  if (watch != PANIO_ARR_UNWATCHED) panio_rt_mark_dirty(panio_app_rt0(), watch);
}
