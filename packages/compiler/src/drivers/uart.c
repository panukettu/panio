/* @snippet panio_uart_init */
static void panio_uart_init(panio_uart_t *dev) {
  panio_hal_uart_configure(dev->bus, dev->tx, dev->rx, dev->baud);
}

/* @snippet panio_uart_error */
static uint8_t panio_uart_error(panio_err_t err) {
  return err == PANIO_ERR_OVERRUN ? PANIO_SYM_overrun : PANIO_SYM_framing;
}

/* @snippet panio_uart_send */
static panio_poll_t panio_uart_send(panio_uart_t *dev, panio_uart_write_op_t *op,
                                     const uint8_t *bytes, uint16_t len, const panio_ctx_t *ctx) {
  if (op->started) {
    dev->tx_busy = false;
  } else if (len != 0) {
    if (dev->tx_busy) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    panio_err_t status = panio_hal_uart_write_async(dev->bus, bytes, len, ctx->task_id, &op->err);
    if (status == PANIO_OK) {
      op->started = true;
      dev->tx_busy = true;
      return PANIO_POLL_PENDING;
    }
    op->err = status;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = panio_uart_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_uart_write */
static panio_poll_t panio_uart_write(panio_uart_t *dev, panio_uart_text_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->len == 0) {
    if (dev->cut) {
      dev->cut = false;
      op->write.result.error = PANIO_SYM_buffer_overflow;
      return PANIO_POLL_READY;
    }
    /* A second task can format its message while the HAL is still sending this one. */
    op->len = (uint16_t)strlen(dev->tx_buf);
    memcpy(op->bytes, dev->tx_buf, op->len);
  }
  return panio_uart_send(dev, &op->write, op->bytes, op->len, ctx);
}

/* @snippet panio_uart_write_byte */
static panio_poll_t panio_uart_write_byte(panio_uart_t *dev, panio_uart_write_op_t *op,
                                           const panio_ctx_t *ctx) {
  return panio_uart_send(dev, op, &op->value, 1, ctx);
}

/* @snippet panio_uart_next */
static panio_poll_t panio_uart_next(panio_uart_t *dev, panio_uart_read_op_t *op,
                                     const panio_ctx_t *ctx) {
  if (!op->started && dev->rx_busy) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  while (op->err == PANIO_OK && dev->count != 0) {
    uint8_t byte = dev->rx_buf[dev->head++];
    if (dev->head == dev->rx_cap) dev->head = 0;
    dev->count--;
    if (!dev->discard_line) {
      op->byte.value = byte;
      return PANIO_POLL_READY;
    }
    dev->discard_line = byte != '\n';
  }
  if (op->err == PANIO_OK) {
    panio_err_t status = panio_hal_uart_read_async(dev->bus, dev->rx_buf + dev->head,
                                                   (uint16_t)(dev->rx_cap - dev->head),
                                                   &dev->count, ctx->task_id, &op->err);
    if (status == PANIO_OK) {
      op->started = true;
      dev->rx_busy = true;
      return PANIO_POLL_PENDING;
    }
    op->err = status;
  }
  dev->count = 0;
  op->byte.error = panio_uart_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_uart_read_byte */
static panio_poll_t panio_uart_read_byte(panio_uart_t *dev, panio_uart_read_op_t *op,
                                          const panio_ctx_t *ctx) {
  if (panio_uart_next(dev, op, ctx) == PANIO_POLL_PENDING) return PANIO_POLL_PENDING;
  dev->rx_busy = false;
  op->byte.ok = op->err == PANIO_OK;
  return PANIO_POLL_READY;
}

/* @snippet panio_uart_read_line */
static uint8_t panio_uart_width(const uint8_t *bytes, uint16_t left) {
  uint8_t first = bytes[0];
  if (first < 0x80) return 1;
  if (first < 0xC2 || first > 0xF4) return 0;
  uint8_t width = 2 + (first >= 0xE0) + (first >= 0xF0);
  if (left < width) return 0;
  for (uint8_t i = 1; i < width; i++) {
    if ((bytes[i] & 0xC0) != 0x80) return 0;
  }
  uint8_t second = bytes[1];
  if ((first == 0xE0 && second < 0xA0) || (first == 0xED && second >= 0xA0)) return 0;
  if ((first == 0xF0 && second < 0x90) || (first == 0xF4 && second >= 0x90)) return 0;
  return width;
}

/* Preserve valid UTF-8 and replace each malformed byte with U+FFFD. line_buf has room for a NUL
 * after rx_cap bytes. */
static bool panio_uart_decode(panio_uart_t *dev, uint16_t length) {
  uint8_t *line = (uint8_t *)dev->line_buf;
  if (length && line[length - 1] == '\r') length--;
  for (uint16_t pos = 0; pos < length;) {
    uint8_t width = panio_uart_width(line + pos, length - pos);
    if (width) {
      pos += width;
      continue;
    }
    if (length + 2u > dev->rx_cap) return false;
    memmove(line + pos + 3, line + pos + 1, length - pos - 1);
    line[pos++] = 0xEF;
    line[pos++] = 0xBF;
    line[pos++] = 0xBD;
    length += 2;
  }
  line[length] = 0;
  return true;
}

static panio_poll_t panio_uart_read_line(panio_uart_t *dev, panio_uart_read_op_t *op,
                                          const panio_ctx_t *ctx) {
  while (panio_uart_next(dev, op, ctx) == PANIO_POLL_READY) {
    uint8_t byte = op->byte.value;
    if (op->err != PANIO_OK || byte == '\n') {
      dev->rx_busy = false;
      if (op->err != PANIO_OK) {
        op->line.error = op->byte.error;
      } else if (!panio_uart_decode(dev, op->length)) {
        op->line.error = PANIO_SYM_buffer_overflow;
      } else {
        op->line.ok = true;
        op->line.value = dev->line_buf;
      }
      return PANIO_POLL_READY;
    }
    if (op->length >= dev->rx_cap + (byte == '\r')) {
      dev->rx_busy = false;
      dev->discard_line = true;
      op->line.error = PANIO_SYM_buffer_overflow;
      return PANIO_POLL_READY;
    }
    dev->line_buf[op->length++] = (char)byte;
  }
  return PANIO_POLL_PENDING;
}
