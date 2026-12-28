/* @snippet panio_ap33772s_finish */
static panio_poll_t panio_ap33772s_finish(panio_ap33772s_t *dev, panio_ap33772s_op_t *op,
                                          uint8_t error) {
  if (op->step) dev->busy = false;
  op->result.ok = op->err == PANIO_OK && error == 0;
  op->result.error = op->err == PANIO_OK ? error : panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_ap33772s_transfer */
static panio_poll_t panio_ap33772s_transfer(panio_ap33772s_t *dev, panio_ap33772s_op_t *op,
                                            uint8_t reg, uint8_t len, const panio_ctx_t *ctx) {
  if (!op->step && dev->busy) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  op->tx[0] = reg;
  panio_err_t status;
  if (len) {
    status = panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx, len,
                                            ctx->task_id, &op->err);
  } else {
    status = panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, 3, ctx->task_id, &op->err);
  }
  if (status == PANIO_OK) dev->busy = true;
  if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  return panio_ap33772s_finish(dev, op, 0);
}

/* @snippet panio_ap33772s_read_status */
static panio_poll_t panio_ap33772s_status(panio_ap33772s_t *dev, panio_ap33772s_op_t *op,
                                          const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return panio_ap33772s_finish(dev, op, 0);
  switch (op->step) {
    case 0: return panio_ap33772s_transfer(dev, op, 0x01, 1, ctx);
    case 1:
      op->status.value.ready = (op->rx[0] & 2) != 0;
      op->status.value.newPdo = (op->rx[0] & 4) != 0;
      return panio_ap33772s_transfer(dev, op, 0x11, 2, ctx);
    case 2:
      op->status.value.voltageMv = (op->rx[0] | ((uint16_t)op->rx[1] << 8)) * 80u;
      return panio_ap33772s_transfer(dev, op, 0x12, 1, ctx);
    case 3:
      op->status.value.currentMa = op->rx[0] * 24u;
      return panio_ap33772s_transfer(dev, op, 0x13, 1, ctx);
    default:
      op->status.value.tempC = op->rx[0];
      return panio_ap33772s_finish(dev, op, 0);
  }
}

static panio_poll_t panio_ap33772s_read_status(panio_ap33772s_t *dev, panio_ap33772s_op_t *op,
                                               const panio_ctx_t *ctx) {
  panio_poll_t poll = panio_ap33772s_status(dev, op, ctx);
  op->status.ok = op->result.ok;
  op->status.error = op->result.error;
  return poll;
}

/* @snippet panio_ap33772s_read_pdo_count */
static panio_poll_t panio_ap33772s_count(panio_ap33772s_t *dev, panio_ap33772s_op_t *op,
                                         const panio_ctx_t *ctx) {
  if (!op->step) return panio_ap33772s_transfer(dev, op, 0x20, 26, ctx);
  op->count.value = 0;
  for (uint8_t i = 1; i < 26; i += 2) op->count.value += op->rx[i] >> 7;
  return panio_ap33772s_finish(dev, op, 0);
}

static panio_poll_t panio_ap33772s_read_pdo_count(panio_ap33772s_t *dev, panio_ap33772s_op_t *op,
                                                  const panio_ctx_t *ctx) {
  panio_poll_t poll = panio_ap33772s_count(dev, op, ctx);
  op->count.ok = op->result.ok;
  op->count.error = op->result.error;
  return poll;
}

/* @snippet panio_ap33772s_request */
static uint8_t panio_ap33772s_response(uint8_t response) {
  switch (response) {
    case 1: return 0;
    case 2: return PANIO_SYM_invalid;
    case 3: return PANIO_SYM_not_supported;
    default: return PANIO_SYM_failed;
  }
}

static panio_poll_t panio_ap33772s_poll(panio_ap33772s_t *dev, panio_ap33772s_op_t *op,
                                        const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return panio_ap33772s_finish(dev, op, 0);
  if (op->step == 1) return panio_ap33772s_transfer(dev, op, 0x01, 1, ctx);
  if (op->step == 2 && (op->rx[0] & 2)) op->step = 3;
  if (op->step == 3) return panio_ap33772s_transfer(dev, op, 0x33, 1, ctx);
  uint8_t code = op->rx[0] & 7;
  if (op->step == 4 && code) {
    return panio_ap33772s_finish(dev, op, panio_ap33772s_response(code));
  }
  if (++op->polls >= 100) return panio_ap33772s_finish(dev, op, PANIO_SYM_timeout);
  op->step--;
  panio_rt_sleep_ms(ctx->rt, ctx->task_id, 5);
  return PANIO_POLL_PENDING;
}

static panio_poll_t panio_ap33772s_request(panio_ap33772s_t *dev, panio_ap33772s_op_t *op,
                                           const panio_ctx_t *ctx, uint8_t voltage) {
  if (op->step) return panio_ap33772s_poll(dev, op, ctx);
  if (!op->pdo_index || op->pdo_index > 13 || op->current_index > 15) {
    return panio_ap33772s_finish(dev, op, PANIO_SYM_invalid);
  }
  op->tx[1] = voltage;
  op->tx[2] = (op->pdo_index << 4) | op->current_index;
  return panio_ap33772s_transfer(dev, op, 0x31, 0, ctx);
}

/* @snippet panio_ap33772s_request_fixed */
static panio_poll_t panio_ap33772s_request_fixed(panio_ap33772s_t *dev, panio_ap33772s_op_t *op,
                                                 const panio_ctx_t *ctx) {
  return panio_ap33772s_request(dev, op, ctx, 0);
}

/* @snippet panio_ap33772s_request_pps */
static panio_poll_t panio_ap33772s_request_pps(panio_ap33772s_t *dev, panio_ap33772s_op_t *op,
                                               const panio_ctx_t *ctx) {
  uint16_t unit = op->pdo_index < 8 ? 100 : 200;
  if (!op->voltage_mv || op->voltage_mv % unit || op->voltage_mv / unit > 255) {
    return panio_ap33772s_finish(dev, op, PANIO_SYM_invalid);
  }
  return panio_ap33772s_request(dev, op, ctx, (uint8_t)(op->voltage_mv / unit));
}
