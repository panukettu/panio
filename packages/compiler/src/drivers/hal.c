/* @snippet panio_hal_error */
static uint8_t panio_hal_error(panio_err_t err) {
  switch (err) {
    case PANIO_ERR_NACK:
      return PANIO_SYM_nack;
    case PANIO_ERR_TIMEOUT:
      return PANIO_SYM_timeout;
    case PANIO_ERR_ARB:
      return PANIO_SYM_arbitration_lost;
    case PANIO_ERR_FRAMING:
      return PANIO_SYM_framing;
    case PANIO_ERR_OVERRUN:
      return PANIO_SYM_overrun;
    case PANIO_ERR_INVALID:
      return PANIO_SYM_invalid;
    case PANIO_ERR_BUSY:
      return PANIO_SYM_busy;
    default:
      return PANIO_SYM_bus;
  }
}

/* @snippet panio_bytes_copy */
/* The HAL reads a copy, because the array can move on the heap meanwhile. */
static uint8_t *panio_bytes_copy(const uint8_t *data, uint16_t len, const char *file,
                                 uint16_t line) {
  uint8_t *copy = panio_heap_alloc(len, file, line);
  if (len != 0) memcpy(copy, data, len);
  return copy;
}

/* @snippet panio_bytes_take */
/* Moves what the HAL has received into the array, which can be shorter by now. */
static void panio_bytes_take(uint8_t *data, uint16_t cap, uint8_t *bytes, size_t len) {
  if (len > cap) len = cap;
  if (len != 0) memcpy(data, bytes, len);
  panio_heap_free(bytes);
}
