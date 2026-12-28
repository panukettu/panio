/* @snippet panio_rtc_decimal */
static uint8_t panio_rtc_decimal(uint8_t bcd) {
  return (uint8_t)((bcd >> 4) * 10 + (bcd & 0x0F));
}

/* @snippet panio_rtc_bcd */
static uint8_t panio_rtc_bcd(uint8_t value) {
  return (uint8_t)((value / 10) << 4 | value % 10);
}

/* @snippet panio_rtc_is_date */
/* For the years 1900 to 2099. */
static bool panio_rtc_is_date(uint16_t year, uint8_t month, uint8_t day) {
  if (month < 1 || month > 12 || day < 1) return false;
  if (month == 2) return day <= (year % 4 == 0 && year != 1900 ? 29 : 28);
  return day <= (month == 4 || month == 6 || month == 9 || month == 11 ? 30 : 31);
}

/* @snippet panio_rtc_weekday */
/* Sunday is 0. */
static uint8_t panio_rtc_weekday(uint16_t year, uint8_t month, uint8_t day) {
  static const uint8_t PANIO_RTC_OFFSETS[] PANIO_PROGMEM = {0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4};
  uint16_t y = year - (month < 3);
  uint8_t offset = PANIO_READ_U8(&PANIO_RTC_OFFSETS[month - 1]);
  return (uint8_t)((y + y / 4 - y / 100 + y / 400 + offset + day) % 7);
}

/* @snippet panio_ds1307_read */
static uint8_t panio_ds1307_hours(uint8_t raw) {
  if (!(raw & 0x40)) return panio_rtc_decimal(raw & 0x3F);
  return panio_rtc_decimal(raw & 0x1F) % 12 + ((raw & 0x20) ? 12 : 0);
}

static panio_poll_t panio_ds1307_read(const panio_ds1307_t *dev, panio_ds1307_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->step == 0) {
    op->tx[0] = 0x00;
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
  op->reading.value.year = 2000 + panio_rtc_decimal(rx[6]);
  op->reading.value.month = panio_rtc_decimal(rx[5] & 0x1F);
  op->reading.value.day = panio_rtc_decimal(rx[4] & 0x3F);
  op->reading.value.hours = panio_ds1307_hours(rx[2]);
  op->reading.value.minutes = panio_rtc_decimal(rx[1] & 0x7F);
  op->reading.value.seconds = panio_rtc_decimal(rx[0] & 0x7F);
  op->reading.value.halted = (rx[0] & 0x80) != 0;
  return PANIO_POLL_READY;
}

/* @snippet panio_ds1307_set */
static bool panio_ds1307_valid(const panio_ds1307_op_t *op) {
  return op->time.year >= 2000 && op->time.year <= 2099 &&
         panio_rtc_is_date(op->time.year, op->time.month, op->time.day) && op->time.hours < 24 &&
         op->time.minutes < 60 && op->time.seconds < 60;
}

/* Starts the oscillator, whose halt bit is above the seconds, and turns the square wave off. */
static panio_err_t panio_ds1307_store(const panio_ds1307_t *dev, panio_ds1307_op_t *op,
                                      const panio_ctx_t *ctx) {
  op->tx[0] = 0x00;
  op->tx[1] = panio_rtc_bcd(op->time.seconds);
  op->tx[2] = panio_rtc_bcd(op->time.minutes);
  op->tx[3] = panio_rtc_bcd(op->time.hours);
  op->tx[4] = panio_rtc_weekday(op->time.year, op->time.month, op->time.day) + 1;
  op->tx[5] = panio_rtc_bcd(op->time.day);
  op->tx[6] = panio_rtc_bcd(op->time.month);
  op->tx[7] = panio_rtc_bcd((uint8_t)(op->time.year - 2000));
  op->tx[8] = 0x00;
  return panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, 9, ctx->task_id, &op->err);
}

static panio_poll_t panio_ds1307_set(const panio_ds1307_t *dev, panio_ds1307_op_t *op,
                                     const panio_ctx_t *ctx) {
  if (op->step == 0) {
    if (!panio_ds1307_valid(op)) {
      op->result.error = PANIO_SYM_invalid_time;
      return PANIO_POLL_READY;
    }
    panio_err_t status = panio_ds1307_store(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_ds1307_ram */
enum { PANIO_DS1307_RAM = 0x08, PANIO_DS1307_RAM_SIZE = 56, PANIO_DS1307_CHUNK = 8 };
enum { PANIO_DS1307_START = 0, PANIO_DS1307_NEXT, PANIO_DS1307_SENT };

static uint8_t panio_ds1307_chunk(const panio_ds1307_ram_op_t *op) {
  uint16_t left = op->len - op->done;
  return left < PANIO_DS1307_CHUNK ? (uint8_t)left : PANIO_DS1307_CHUNK;
}

/* op->buf holds a register address and the bytes on their way to or from it. */
static panio_err_t panio_ds1307_transfer(const panio_ds1307_t *dev, panio_ds1307_ram_op_t *op,
                                         const panio_ctx_t *ctx) {
  uint8_t len = panio_ds1307_chunk(op);
  op->buf[0] = (uint8_t)(PANIO_DS1307_RAM + op->offset + op->done);
  if (op->rx != NULL) {
    return panio_hal_i2c_write_read_async(dev->bus, dev->address, op->buf, 1, &op->buf[1], len,
                                          ctx->task_id, &op->err);
  }
  panio_dev_load(&op->buf[1], &op->tx[op->done], len, op->tx_flash);
  return panio_hal_i2c_write_async(dev->bus, dev->address, op->buf, len + 1, ctx->task_id,
                                   &op->err);
}

static void panio_ds1307_advance(panio_ds1307_ram_op_t *op) {
  uint8_t len = panio_ds1307_chunk(op);
  if (op->rx != NULL) memcpy(&op->rx[op->done], &op->buf[1], len);
  op->done += len;
  op->step = PANIO_DS1307_NEXT;
}

static panio_poll_t panio_ds1307_ram(panio_ds1307_t *dev, panio_ds1307_ram_op_t *op,
                                     const panio_ctx_t *ctx) {
  if ((uint32_t)op->offset + op->len > PANIO_DS1307_RAM_SIZE) {
    op->result.error = PANIO_SYM_invalid_address;
    return PANIO_POLL_READY;
  }
  if (op->step == PANIO_DS1307_START) {
    if (dev->busy) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    dev->busy = true;
    op->step = PANIO_DS1307_NEXT;
  }
  if (op->step == PANIO_DS1307_SENT && op->err == PANIO_OK) panio_ds1307_advance(op);
  if (op->err == PANIO_OK && op->done < op->len) {
    panio_err_t status = panio_ds1307_transfer(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_ds1307_read_ram */
static panio_poll_t panio_ds1307_read_ram(panio_ds1307_t *dev, panio_ds1307_ram_op_t *op,
                                          const panio_ctx_t *ctx) {
  return panio_ds1307_ram(dev, op, ctx);
}

/* @snippet panio_ds1307_write_ram */
static panio_poll_t panio_ds1307_write_ram(panio_ds1307_t *dev, panio_ds1307_ram_op_t *op,
                                           const panio_ctx_t *ctx) {
  return panio_ds1307_ram(dev, op, ctx);
}
