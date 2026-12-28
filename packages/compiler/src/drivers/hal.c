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
static void *panio_bytes_copy(const void *data, size_t len, const char *file, uint16_t line) {
  void *copy = panio_heap_alloc(len, file, line);
  if (len != 0) memcpy(copy, data, len);
  return copy;
}

/* @snippet panio_bytes_take */
/* Moves what the HAL has received into the array, which can be shorter by now, and returns how many
 * bytes fit. */
static size_t panio_bytes_take(void *data, size_t cap, void *bytes, size_t len) {
  if (len > cap) len = cap;
  if (len != 0) memcpy(data, bytes, len);
  panio_heap_free(bytes);
  return len;
}
