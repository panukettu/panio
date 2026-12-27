/* @snippet panio_ina_amps */
/* 0 for a shunt that is not a positive, finite resistance. */
static float panio_ina_amps(float volts, float shunt_ohms) {
  bool valid = shunt_ohms > 0.0f && shunt_ohms - shunt_ohms == 0.0f;
  return valid ? volts / shunt_ohms : 0.0f;
}

/* @snippet panio_ina_prepare */
enum { PANIO_INA_UNCONFIGURED = 0, PANIO_INA_CONFIGURING, PANIO_INA_READY };

/* Step 0 writes the configuration, step 1 follows it and step 2 reads the first register. Returns
 * true while the task has to wait: for the first conversion, or for the read that configures. */
static bool panio_ina_prepare(uint8_t *state, uint8_t *step, panio_err_t err, uint8_t conversion_ms,
                              const panio_ctx_t *ctx) {
  if (*step == 0 && *state == PANIO_INA_CONFIGURING) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return true;
  }
  if (*step == 0 && *state == PANIO_INA_READY) *step = 2;
  if (*step == 2) *state = PANIO_INA_READY;
  if (*step != 1) return false;
  if (err != PANIO_OK) {
    *state = PANIO_INA_UNCONFIGURED;
    return false;
  }
  *step = 2;
  panio_rt_sleep_ms(ctx->rt, ctx->task_id, conversion_ms);
  return true;
}

/* @snippet panio_ina226_read */
enum { PANIO_INA226_CONVERSION_MS = 4 };

/* INA231 has no ID registers and its B variant powers up asleep, so the first read configures the
 * chip instead of probing it. */
static panio_err_t panio_ina226_transfer(panio_ina226_t *dev, panio_ina226_op_t *op,
                                         const panio_ctx_t *ctx) {
  if (op->step == 0) {
    op->tx[0] = 0x00;
    op->tx[1] = 0x41; /* no averaging, 1.1 ms per conversion */
    op->tx[2] = 0x27; /* shunt and bus, continuous */
    panio_err_t status =
        panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, 3, ctx->task_id, &op->err);
    if (status == PANIO_OK) dev->state = PANIO_INA_CONFIGURING;
    return status;
  }
  op->tx[0] = op->step - 1;
  return panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx, 2, ctx->task_id,
                                        &op->err);
}

static panio_poll_t panio_ina226_read(panio_ina226_t *dev, panio_ina226_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (panio_ina_prepare(&dev->state, &op->step, op->err, PANIO_INA226_CONVERSION_MS, ctx)) {
    return PANIO_POLL_PENDING;
  }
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
  op->result.value.currentAmps = panio_ina_amps(op->result.value.shuntVolts, dev->shunt_ohms);
  op->result.value.powerWatts = op->result.value.busVolts * op->result.value.currentAmps;
  return PANIO_POLL_READY;
}
