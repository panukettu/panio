/* @snippet panio_ads1115_read */
static uint8_t panio_ads1115_gain(uint16_t range_mv) {
  switch (range_mv) {
    case 6144: return 0;
    case 4096: return 1;
    case 2048: return 2;
    case 1024: return 3;
    case 512: return 4;
    default: return 5;
  }
}

static panio_err_t panio_ads1115_transfer(panio_ads1115_t *dev, panio_ads1115_op_t *op,
                                          const panio_ctx_t *ctx) {
  if (op->step == 0) {
    if (dev->busy) return PANIO_ERR_BUSY;
    op->tx[0] = 1;
    op->tx[1] = 0xC1 | (op->channel << 4) | (panio_ads1115_gain(dev->range_mv) << 1);
    op->tx[2] = 0x83;
    panio_err_t status =
        panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, 3, ctx->task_id, &op->err);
    dev->busy = status == PANIO_OK;
    return status;
  }
  op->tx[0] = op->step == 2 ? 1 : 0;
  return panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx, 2,
                                         ctx->task_id, &op->err);
}

static panio_poll_t panio_ads1115_read(panio_ads1115_t *dev, panio_ads1115_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (op->channel > 3) {
    op->result.error = PANIO_SYM_invalid_channel;
    return PANIO_POLL_READY;
  }
  if (op->err == PANIO_OK && op->step == 1) {
    op->step = 2;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 9);
    return PANIO_POLL_PENDING;
  }
  if (op->err == PANIO_OK && op->step == 3 && !(op->rx[0] & 0x80)) {
    if (++op->polls < 4) {
      op->step = 2;
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    op->err = PANIO_ERR_TIMEOUT;
  }
  if (op->err == PANIO_OK && op->step < 4) {
    panio_err_t status = panio_ads1115_transfer(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  if (op->step != 0) dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (op->result.ok) {
    int16_t raw = (int16_t)panio_i2c_word(op->rx);
    op->result.value = (raw / 32768.0f) * (dev->range_mv / 1000.0f);
  } else {
    op->result.error = panio_i2c_error(op->err);
  }
  return PANIO_POLL_READY;
}
