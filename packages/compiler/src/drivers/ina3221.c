/* @snippet panio_ina3221_read */
/* Both kinds of registers hold a signed 13-bit value above three unused bits. */
static int16_t panio_ina3221_counts(const uint8_t *rx) {
  return (int16_t)(panio_i2c_word(rx) & 0xFFF8u) / 8;
}

static panio_err_t panio_ina3221_transfer(const panio_ina3221_t *dev, panio_ina3221_op_t *op,
                                          const panio_ctx_t *ctx) {
  if (op->step == 0) {
    op->tx[0] = 0x00;
    op->tx[1] = 0x71; /* three channels, no averaging, 1.1 ms per conversion */
    op->tx[2] = 0x27; /* shunt and bus, continuous */
    return panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, 3, ctx->task_id, &op->err);
  }
  op->tx[0] = (op->channel - 1) * 2 + op->step - 1;
  return panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx, 2, ctx->task_id,
                                        &op->err);
}

static panio_poll_t panio_ina3221_read(panio_ina3221_t *dev, panio_ina3221_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (op->channel < 1 || op->channel > 3) {
    op->result.error = PANIO_SYM_invalid_channel;
    return PANIO_POLL_READY;
  }
  if (op->err == PANIO_OK && op->step == 1) {
    dev->configured = true;
    op->step = 2;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 9); /* first conversion of every channel */
    return PANIO_POLL_PENDING;
  }
  if (op->step == 0 && dev->configured) op->step = 2;
  if (op->err == PANIO_OK && op->step < 4) {
    if (op->step == 3) op->result.value.shuntVolts = panio_ina3221_counts(op->rx) * 40e-6f;
    panio_err_t status = panio_ina3221_transfer(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = panio_i2c_error(op->err);
    return PANIO_POLL_READY;
  }
  op->result.value.busVolts = panio_ina3221_counts(op->rx) * 8e-3f;
  op->result.value.currentAmps = op->result.value.shuntVolts / dev->shunt_ohms[op->channel - 1];
  op->result.value.powerWatts = op->result.value.busVolts * op->result.value.currentAmps;
  return PANIO_POLL_READY;
}
