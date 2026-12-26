/* @snippet panio_ds3231_registers */
static panio_err_t panio_ds3231_registers(const panio_ds3231_t *dev, panio_ds3231_op_t *op,
                                          uint8_t reg, uint8_t len, const panio_ctx_t *ctx) {
  op->tx[0] = reg;
  return panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx, len,
                                         ctx->task_id, &op->err);
}

/* @snippet panio_ds3231_read */
static uint8_t panio_ds3231_decimal(uint8_t bcd) {
  return (bcd >> 4) * 10 + (bcd & 0x0F);
}

static uint8_t panio_ds3231_hours(uint8_t raw) {
  if (!(raw & 0x40)) return panio_ds3231_decimal(raw & 0x3F);
  return panio_ds3231_decimal(raw & 0x1F) % 12 + ((raw & 0x20) ? 12 : 0);
}

static panio_poll_t panio_ds3231_read(const panio_ds3231_t *dev, panio_ds3231_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->err == PANIO_OK && op->step < 2) {
    if (op->step == 1 && (op->rx[0] & 0x80)) {
      op->reading.error = PANIO_SYM_time_lost;
      return PANIO_POLL_READY;
    }
    panio_err_t status = op->step == 0 ? panio_ds3231_registers(dev, op, 0x0F, 1, ctx)
                                       : panio_ds3231_registers(dev, op, 0x00, 7, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->reading.ok = op->err == PANIO_OK;
  if (!op->reading.ok) {
    op->reading.error = panio_i2c_error(op->err);
    return PANIO_POLL_READY;
  }
  const uint8_t *rx = op->rx;
  op->reading.value.year = ((rx[5] & 0x80) ? 2100 : 2000) + panio_ds3231_decimal(rx[6]);
  op->reading.value.month = panio_ds3231_decimal(rx[5] & 0x1F);
  op->reading.value.day = panio_ds3231_decimal(rx[4] & 0x3F);
  op->reading.value.hours = panio_ds3231_hours(rx[2]);
  op->reading.value.minutes = panio_ds3231_decimal(rx[1] & 0x7F);
  op->reading.value.seconds = panio_ds3231_decimal(rx[0] & 0x7F);
  return PANIO_POLL_READY;
}

/* @snippet panio_ds3231_set */
static uint8_t panio_ds3231_days(uint16_t year, uint8_t month) {
  if (month == 2) return year % 4 == 0 && year != 2100 ? 29 : 28;
  return month == 4 || month == 6 || month == 9 || month == 11 ? 30 : 31;
}

static bool panio_ds3231_valid(const panio_ds3231_op_t *op) {
  return op->year >= 2000 && op->year <= 2199 && op->month >= 1 && op->month <= 12 &&
         op->day >= 1 && op->day <= panio_ds3231_days(op->year, op->month) &&
         op->hours < 24 && op->minutes < 60 && op->seconds < 60;
}

static uint8_t panio_ds3231_bcd(uint8_t value) {
  return (uint8_t)((value / 10) << 4 | value % 10);
}

static uint8_t panio_ds3231_weekday(const panio_ds3231_op_t *op) {
  static const uint8_t offsets[] PANIO_PROGMEM = {0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4};
  uint16_t y = op->year - (op->month < 3);
  uint8_t offset = PANIO_READ_U8(&offsets[op->month - 1]);
  return (y + y / 4 - y / 100 + y / 400 + offset + op->day) % 7 + 1;
}

static panio_err_t panio_ds3231_update(const panio_ds3231_t *dev, panio_ds3231_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (op->step == 1) return panio_ds3231_registers(dev, op, 0x0F, 1, ctx);
  if (op->step == 0) {
    op->tx[0] = 0;
    op->tx[1] = panio_ds3231_bcd(op->seconds);
    op->tx[2] = panio_ds3231_bcd(op->minutes);
    op->tx[3] = panio_ds3231_bcd(op->hours);
    op->tx[4] = panio_ds3231_weekday(op);
    op->tx[5] = panio_ds3231_bcd(op->day);
    op->tx[6] = panio_ds3231_bcd(op->month) | (op->year >= 2100 ? 0x80 : 0);
    op->tx[7] = panio_ds3231_bcd(op->year % 100);
  } else {
    op->tx[0] = 0x0F;
    /* A1F and A2F clear on zero, including alarms raised since the read. */
    op->tx[1] = (uint8_t)((op->rx[0] & 0x7Fu) | 0x03u);
  }
  return panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, op->step == 0 ? 8 : 2,
                                   ctx->task_id, &op->err);
}

static panio_poll_t panio_ds3231_set(const panio_ds3231_t *dev, panio_ds3231_op_t *op,
                                     const panio_ctx_t *ctx) {
  if (op->step == 0 && !panio_ds3231_valid(op)) {
    op->result.error = PANIO_SYM_invalid_time;
    return PANIO_POLL_READY;
  }
  if (op->err == PANIO_OK && op->step < 3) {
    panio_err_t status = panio_ds3231_update(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}
