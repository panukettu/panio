/* @snippet panio_as5600_read */
/* One transfer from STATUS on, so that the magnet flags belong to the angle. */
static panio_poll_t panio_as5600_read(const panio_as5600_t *dev, panio_as5600_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->step == 0) {
    op->tx[0] = 0x0B;
    panio_err_t status = panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx,
                                                        3, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = panio_i2c_error(op->err);
    return PANIO_POLL_READY;
  }
  const uint8_t *rx = op->rx;
  uint16_t raw = (((uint16_t)rx[1] & 0x0Fu) << 8) | rx[2];
  op->result.value.raw = raw;
  op->result.value.degrees = (float)raw * (360.0f / 4096.0f);
  op->result.value.magnetDetected = (rx[0] & 0x20u) != 0;
  op->result.value.magnetTooWeak = (rx[0] & 0x10u) != 0;
  op->result.value.magnetTooStrong = (rx[0] & 0x08u) != 0;
  return PANIO_POLL_READY;
}
