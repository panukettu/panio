/* @snippet panio_i2c_error */
static uint8_t panio_i2c_error(panio_err_t err) {
  switch (err) {
    case PANIO_ERR_NACK:
      return PANIO_SYM_nack;
    case PANIO_ERR_TIMEOUT:
      return PANIO_SYM_timeout;
    case PANIO_ERR_ARB:
      return PANIO_SYM_arbitration_lost;
    default:
      return PANIO_SYM_bus_error;
  }
}

/* @snippet panio_i2c_retry */
/* True means a transfer or a retry timer will wake this task. */
static bool panio_i2c_retry(panio_err_t status, uint8_t *step, uint8_t *retries,
                            panio_err_t *err, const panio_ctx_t *ctx) {
  if (status == PANIO_ERR_BUSY && *retries < 100) {
    *retries += 1;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return true;
  }
  *retries = 0;
  if (status != PANIO_OK) {
    *err = status == PANIO_ERR_BUSY ? PANIO_ERR_TIMEOUT : status;
    return false;
  }
  *step += 1;
  return true;
}

/* @snippet panio_i2c_word */
static uint16_t panio_i2c_word(const uint8_t *rx) {
  return (uint16_t)((uint16_t)rx[0] << 8 | rx[1]);
}
