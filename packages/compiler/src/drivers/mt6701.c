/* @snippet panio_mt6701_read */
/* One transfer for both bytes: the angle can change between two. */
static panio_poll_t panio_mt6701_read(const panio_mt6701_t *dev, panio_mt6701_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->step == 0) {
    op->tx[0] = 0x03;
    panio_err_t status = panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx,
                                                        2, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = panio_i2c_error(op->err);
    return PANIO_POLL_READY;
  }
  uint16_t raw = ((uint16_t)op->rx[0] << 6) | (uint16_t)(op->rx[1] >> 2);
  op->result.value.raw = raw;
  op->result.value.degrees = (float)raw * (360.0f / 16384.0f);
  return PANIO_POLL_READY;
}
