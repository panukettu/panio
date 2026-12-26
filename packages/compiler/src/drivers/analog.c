/* @snippet panio_analog_read */
static panio_poll_t panio_analog_read(const panio_analog_t *dev, panio_analog_op_t *op,
                                      const panio_ctx_t *ctx) {
  uint8_t samples = dev->samples == 0 ? 1 : dev->samples;
  if (samples > 64) samples = 64;
  if (op->done && op->err == PANIO_OK) op->sum += op->sample;
  if (op->done == samples) {
    op->result = (uint16_t)((op->sum + samples / 2) / samples);
    return PANIO_POLL_READY;
  }
  op->err = panio_hal_adc_read_async(dev->pin, ctx->task_id, &op->sample);
  if (op->err == PANIO_OK) {
    op->done++;
    op->retries = 0;
    return PANIO_POLL_PENDING;
  }
  if (op->err == PANIO_ERR_BUSY && op->retries < 100) {
    op->retries++;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  op->result = 0;
  return PANIO_POLL_READY;
}

/* @snippet panio_analog_read_ratio */
static panio_poll_t panio_analog_read_ratio(const panio_analog_t *dev, panio_analog_op_t *op,
                                            const panio_ctx_t *ctx) {
  panio_poll_t state = panio_analog_read(dev, op, ctx);
  if (state == PANIO_POLL_READY) op->ratio = (float)op->result / 65535.0f;
  return state;
}
