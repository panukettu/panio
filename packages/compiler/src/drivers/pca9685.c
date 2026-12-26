/* @snippet panio_pca9685_send */
static panio_poll_t panio_pca9685_send(const panio_pca9685_t *dev, panio_pca9685_op_t *op,
                                       uint8_t len, const panio_ctx_t *ctx) {
  if (len != 0) {
    panio_err_t status =
        panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, len, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_pca9685_init */
static uint8_t panio_pca9685_prescale(uint32_t freq_hz) {
  float divisor = 25000000.0f / (4096.0f * freq_hz) + 0.5f;
  if (divisor < 4.0f) return 3;
  if (divisor >= 256.0f) return 255;
  return (uint8_t)divisor - 1;
}

static panio_poll_t panio_pca9685_init(panio_pca9685_t *dev, panio_pca9685_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK || op->step == 5) {
    dev->ready = op->err == PANIO_OK;
    return panio_pca9685_send(dev, op, 0, ctx);
  }
  op->tx[0] = 0;
  switch (op->step) {
    case 0:
      dev->ready = false;
      dev->prescale = panio_pca9685_prescale(dev->freq_hz);
      op->tx[1] = 0x30;
      break;
    case 1:
      op->tx[0] = 0xFE;
      op->tx[1] = dev->prescale;
      break;
    case 2:
      op->tx[1] = 0x20;
      break;
    case 3:
      op->step++;
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    default:
      op->tx[1] = 0xA0;
      break;
  }
  return panio_pca9685_send(dev, op, 2, ctx);
}

/* @snippet panio_pca9685_set_duty */
static panio_poll_t panio_pca9685_set_duty(const panio_pca9685_t *dev, panio_pca9685_op_t *op,
                                           const panio_ctx_t *ctx) {
  if (op->step != 0) return panio_pca9685_send(dev, op, 0, ctx);
  if (op->channel > 15 || !dev->ready) {
    op->result.error = op->channel > 15 ? PANIO_SYM_invalid_channel : PANIO_SYM_not_initialized;
    return PANIO_POLL_READY;
  }
  float duty = op->duty > 1.0f ? 1.0f : op->duty;
  uint16_t ticks = duty > 0.0f ? (uint16_t)(duty * 4096.0f + 0.5f) : 0;
  uint16_t on = ticks == 4096 ? 4096 : 0;
  uint16_t off = ticks == 0 ? 4096 : ticks - on;
  op->tx[0] = 0x06 + 4 * op->channel;
  op->tx[1] = 0;
  op->tx[2] = (uint8_t)(on >> 8);
  op->tx[3] = (uint8_t)off;
  op->tx[4] = (uint8_t)(off >> 8);
  return panio_pca9685_send(dev, op, 5, ctx);
}

/* @snippet panio_pca9685_set_pulse_us */
static panio_poll_t panio_pca9685_set_pulse_us(const panio_pca9685_t *dev, panio_pca9685_op_t *op,
                                               const panio_ctx_t *ctx) {
  float period_us = 4096.0f * (dev->prescale + 1) / 25.0f;
  op->duty = op->us / period_us;
  return panio_pca9685_set_duty(dev, op, ctx);
}
