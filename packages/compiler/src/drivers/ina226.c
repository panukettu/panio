/* @snippet panio_ina226_read */
/* INA231 has no ID registers and its B variant powers up asleep, so the first read configures the
 * chip instead of probing it. */
static panio_err_t panio_ina226_transfer(const panio_ina226_t *dev, panio_ina226_op_t *op,
                                         const panio_ctx_t *ctx) {
  if (op->step == 0) {
    op->tx[0] = 0x00;
    op->tx[1] = 0x41; /* no averaging, 1.1 ms per conversion */
    op->tx[2] = 0x27; /* shunt and bus, continuous */
    return panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, 3, ctx->task_id, &op->err);
  }
  op->tx[0] = op->step - 1;
  return panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx, 2, ctx->task_id,
                                        &op->err);
}

static panio_poll_t panio_ina226_read(panio_ina226_t *dev, panio_ina226_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->err == PANIO_OK && op->step == 1) {
    dev->configured = true;
    op->step = 2;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 4); /* first conversion */
    return PANIO_POLL_PENDING;
  }
  if (op->step == 0 && dev->configured) op->step = 2;
  if (op->err == PANIO_OK && op->step < 4) {
    if (op->step == 3) op->result.value.shuntVolts = (int16_t)panio_i2c_word(op->rx) * 2.5e-6f;
    panio_err_t status = panio_ina226_transfer(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = panio_i2c_error(op->err);
    return PANIO_POLL_READY;
  }
  op->result.value.busVolts = (panio_i2c_word(op->rx) & 0x7FFFu) * 1.25e-3f;
  op->result.value.currentAmps = op->result.value.shuntVolts / dev->shunt_ohms;
  op->result.value.powerWatts = op->result.value.busVolts * op->result.value.currentAmps;
  return PANIO_POLL_READY;
}
