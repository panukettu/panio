/* @snippet panio_bm8563_write */
static panio_poll_t panio_bm8563_write(const panio_bm8563_t *dev, panio_bm8563_op_t *op,
                                       uint8_t len, const panio_ctx_t *ctx) {
  if (op->step == 0) {
    panio_err_t status =
        panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, len, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_bm8563_init */
/* Lets the clock run, outside its test modes and without interrupts. */
static panio_poll_t panio_bm8563_init(const panio_bm8563_t *dev, panio_bm8563_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->step == 0) memset(op->tx, 0, 3);
  return panio_bm8563_write(dev, op, 3, ctx);
}

/* @snippet panio_bm8563_read */
static panio_poll_t panio_bm8563_read(const panio_bm8563_t *dev, panio_bm8563_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->step == 0) {
    op->tx[0] = 0x02;
    panio_err_t status = panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx,
                                                        7, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->reading.ok = op->err == PANIO_OK;
  if (!op->reading.ok) {
    op->reading.error = panio_i2c_error(op->err);
    return PANIO_POLL_READY;
  }
  const uint8_t *rx = op->rx;
  op->reading.value.year = ((rx[5] & 0x80) ? 1900 : 2000) + panio_rtc_decimal(rx[6]);
  op->reading.value.month = panio_rtc_decimal(rx[5] & 0x1F);
  op->reading.value.day = panio_rtc_decimal(rx[3] & 0x3F);
  op->reading.value.dayOfWeek = rx[4] & 0x07;
  op->reading.value.hour = panio_rtc_decimal(rx[2] & 0x3F);
  op->reading.value.minute = panio_rtc_decimal(rx[1] & 0x7F);
  op->reading.value.second = panio_rtc_decimal(rx[0] & 0x7F);
  op->reading.value.voltageLow = (rx[0] & 0x80) != 0;
  return PANIO_POLL_READY;
}

/* @snippet panio_bm8563_set */
static bool panio_bm8563_valid(const panio_bm8563_op_t *op) {
  return op->time.year >= 1900 && op->time.year <= 2099 &&
         panio_rtc_is_date(op->time.year, op->time.month, op->time.day) && op->time.hour < 24 &&
         op->time.minute < 60 && op->time.second < 60;
}

/* The century bit stands for 19xx. The voltage-low flag, above the seconds, is cleared. */
static panio_poll_t panio_bm8563_set(const panio_bm8563_t *dev, panio_bm8563_op_t *op,
                                     const panio_ctx_t *ctx) {
  if (op->step == 0) {
    if (!panio_bm8563_valid(op)) {
      op->result.error = PANIO_SYM_invalid_time;
      return PANIO_POLL_READY;
    }
    op->tx[0] = 0x02;
    op->tx[1] = panio_rtc_bcd(op->time.second);
    op->tx[2] = panio_rtc_bcd(op->time.minute);
    op->tx[3] = panio_rtc_bcd(op->time.hour);
    op->tx[4] = panio_rtc_bcd(op->time.day);
    op->tx[5] = panio_rtc_weekday(op->time.year, op->time.month, op->time.day);
    op->tx[6] = panio_rtc_bcd(op->time.month) | (op->time.year < 2000 ? 0x80 : 0);
    op->tx[7] = panio_rtc_bcd(op->time.year % 100);
  }
  return panio_bm8563_write(dev, op, 8, ctx);
}
