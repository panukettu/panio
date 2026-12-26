/* @snippet panio_ina219_read */
static panio_poll_t panio_ina219_read(const panio_ina219_t *dev, panio_ina219_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->err == PANIO_OK && op->step < 2) {
    if (op->step == 1) {
      op->result.value.shuntVolts = (int16_t)panio_i2c_word(op->rx) * 10e-6f;
    }
    op->tx[0] = op->step + 1;
    panio_err_t status = panio_hal_i2c_write_read_async(
        dev->bus, dev->address, op->tx, 1, op->rx, 2, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = panio_i2c_error(op->err);
    return PANIO_POLL_READY;
  }
  op->result.value.busVolts = (panio_i2c_word(op->rx) >> 3) * 0.004f;
  op->result.value.currentAmps = op->result.value.shuntVolts / dev->shunt_ohms;
  op->result.value.powerWatts = op->result.value.busVolts * op->result.value.currentAmps;
  return PANIO_POLL_READY;
}
