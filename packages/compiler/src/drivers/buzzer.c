/* @snippet panio_buzzer_off */
static void panio_buzzer_off(panio_buzzer_t *dev) {
  dev->generation++;
  panio_hal_pwm_stop(dev->pin);
}

/* @snippet panio_buzzer_tone */
static void panio_buzzer_tone(panio_buzzer_t *dev, uint16_t freq_hz) {
  if (freq_hz == 0) {
    panio_buzzer_off(dev);
    return;
  }
  dev->generation++;
  float level = dev->volume;
  if (!(level > 0.0f)) level = 0.0f;
  if (level > 1.0f) level = 1.0f;
  panio_hal_pwm_configure(dev->pin, freq_hz);
  panio_hal_pwm_set_duty_u16(dev->pin, (uint16_t)(level * 0.5f * 65535.0f + 0.5f));
}

/* @snippet panio_buzzer_beep */
static panio_poll_t panio_buzzer_beep(panio_buzzer_t *dev, panio_buzzer_op_t *op,
                                      uint16_t freq_hz, uint32_t duration_ms,
                                      const panio_ctx_t *ctx) {
  if (!op->started) {
    panio_buzzer_tone(dev, freq_hz);
    op->generation = dev->generation;
    op->started = true;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, duration_ms == 0 ? 1 : duration_ms);
    return PANIO_POLL_PENDING;
  }
  if (op->generation == dev->generation) panio_buzzer_off(dev);
  return PANIO_POLL_READY;
}
