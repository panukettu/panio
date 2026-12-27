/* @snippet panio_at24c32_run */
enum {
  PANIO_AT24C32_START = 0,
  PANIO_AT24C32_NEXT,
  PANIO_AT24C32_SENT,
  PANIO_AT24C32_POLL,
  PANIO_AT24C32_POLLED
};
enum { PANIO_AT24C32_SIZE = 4096, PANIO_AT24C32_PAGE = 32 };
/* Later versions of the chip write a page in 5 ms, the first one took up to 20 ms. */
enum { PANIO_AT24C32_WRITE_MS = 5, PANIO_AT24C32_POLLS = 20 };

/* A write that goes past the end of a page would continue at its start. */
static uint16_t panio_at24c32_chunk(const panio_at24c32_t *dev, const panio_at24c32_op_t *op) {
  uint16_t limit = dev->buf_cap;
  uint16_t left = op->len - op->done;
  if (op->rx == NULL) {
    uint16_t room = PANIO_AT24C32_PAGE - (op->address + op->done) % PANIO_AT24C32_PAGE;
    if (room < limit) limit = room;
  }
  return left < limit ? left : limit;
}

/* dev->buf holds the bytes read, or the address and the bytes to write. */
static panio_err_t panio_at24c32_transfer(panio_at24c32_t *dev, panio_at24c32_op_t *op,
                                          const panio_ctx_t *ctx) {
  uint16_t address = op->address + op->done;
  uint16_t len = panio_at24c32_chunk(dev, op);
  op->head[0] = (uint8_t)(address >> 8);
  op->head[1] = (uint8_t)address;
  if (op->rx != NULL) {
    return panio_hal_i2c_write_read_async(dev->bus, dev->address, op->head, sizeof op->head,
                                          dev->buf, len, ctx->task_id, &op->err);
  }
  memcpy(dev->buf, op->head, sizeof op->head);
  panio_dev_load(&dev->buf[sizeof op->head], &op->tx[op->done], len, op->tx_flash);
  return panio_hal_i2c_write_async(dev->bus, dev->address, dev->buf, sizeof op->head + len,
                                   ctx->task_id, &op->err);
}

/* Takes in the last transfer. Returns the milliseconds to wait before the next one. */
static uint8_t panio_at24c32_settle(const panio_at24c32_t *dev, panio_at24c32_op_t *op) {
  if (op->step == PANIO_AT24C32_POLLED) {
    op->step = PANIO_AT24C32_NEXT;
    if (op->err != PANIO_ERR_NACK || op->polls == PANIO_AT24C32_POLLS) return 0;
    op->polls += 1;
    op->err = PANIO_OK;
    op->step = PANIO_AT24C32_POLL;
    return 1;
  }
  if (op->step != PANIO_AT24C32_SENT) return 0;
  op->step = PANIO_AT24C32_NEXT;
  if (op->err != PANIO_OK) return 0;
  uint16_t len = panio_at24c32_chunk(dev, op);
  if (op->rx != NULL) memcpy(&op->rx[op->done], dev->buf, len);
  op->done += len;
  if (op->rx != NULL) return 0;
  op->polls = 0;
  op->step = PANIO_AT24C32_POLL;
  return PANIO_AT24C32_WRITE_MS;
}

/* The chip acknowledges its address again once it has written the page. */
static panio_err_t panio_at24c32_poll(const panio_at24c32_t *dev, panio_at24c32_op_t *op,
                                      const panio_ctx_t *ctx) {
  return panio_hal_i2c_write_async(dev->bus, dev->address, op->head, sizeof op->head, ctx->task_id,
                                   &op->err);
}

static panio_poll_t panio_at24c32_run(panio_at24c32_t *dev, panio_at24c32_op_t *op,
                                      const panio_ctx_t *ctx) {
  if ((uint32_t)op->address + op->len > PANIO_AT24C32_SIZE) {
    op->result.error = PANIO_SYM_invalid_address;
    return PANIO_POLL_READY;
  }
  uint8_t wait = op->step == PANIO_AT24C32_START ? dev->busy : panio_at24c32_settle(dev, op);
  if (wait != 0) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, wait);
    return PANIO_POLL_PENDING;
  }
  if (op->step == PANIO_AT24C32_START) {
    dev->busy = true;
    op->step = PANIO_AT24C32_NEXT;
  }
  bool polls = op->step == PANIO_AT24C32_POLL;
  if (op->err == PANIO_OK && (polls || op->done < op->len)) {
    panio_err_t status =
        polls ? panio_at24c32_poll(dev, op, ctx) : panio_at24c32_transfer(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_at24c32_read */
static panio_poll_t panio_at24c32_read(panio_at24c32_t *dev, panio_at24c32_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_at24c32_run(dev, op, ctx);
}

/* @snippet panio_at24c32_write */
static panio_poll_t panio_at24c32_write(panio_at24c32_t *dev, panio_at24c32_op_t *op,
                                        const panio_ctx_t *ctx) {
  return panio_at24c32_run(dev, op, ctx);
}

/* @snippet panio_at24c32_read_byte */
static panio_poll_t panio_at24c32_read_byte(panio_at24c32_t *dev, panio_at24c32_op_t *op,
                                            const panio_ctx_t *ctx) {
  op->rx = &op->byte.value;
  op->len = 1;
  if (panio_at24c32_run(dev, op, ctx) == PANIO_POLL_PENDING) return PANIO_POLL_PENDING;
  op->byte.ok = op->result.ok;
  op->byte.error = op->result.error;
  return PANIO_POLL_READY;
}

/* @snippet panio_at24c32_write_byte */
static panio_poll_t panio_at24c32_write_byte(panio_at24c32_t *dev, panio_at24c32_op_t *op,
                                             const panio_ctx_t *ctx) {
  op->tx = &op->value;
  op->len = 1;
  return panio_at24c32_run(dev, op, ctx);
}
