/* @snippet panio_bme280_registers */
/* Every command starts with a nonzero register. Keep both buffers reserved through the
 * last poll, including the gaps between calibration reads. */
static panio_err_t panio_bme280_registers(panio_bme280_t *dev, panio_bme280_op_t *op,
                                          const panio_ctx_t *ctx, uint8_t first, uint8_t offset,
                                          uint8_t len) {
  if (op->step == 0 && dev->tx[0] != 0) return PANIO_ERR_BUSY;
  dev->tx[0] = first;
  panio_err_t status = panio_hal_i2c_write_read_async(
      dev->bus, dev->address, dev->tx, 1, &dev->rx[offset], len, ctx->task_id, &op->err);
  if (op->step == 0 && status != PANIO_OK) dev->tx[0] = 0;
  return status;
}

/* @snippet panio_bme280_start */
static bool panio_bme280_start(panio_bme280_op_t *op, panio_err_t status, const panio_ctx_t *ctx) {
  /* The error symbol is unused until completion, so it can count retries in the existing frame. */
  return panio_i2c_retry(status, &op->step, &op->result.error, &op->err, ctx);
}

/* @snippet panio_bme280_init */
enum { PANIO_BME280_HUMIDITY = 26, PANIO_BME280_CHIP_ID = 0x60 };

static uint16_t panio_u16_le(const uint8_t *bytes) {
  return (uint16_t)(bytes[0] | (uint16_t)bytes[1] << 8);
}

/* rx holds registers 0x88..0xA1 followed by 0xE1..0xE7. */
static void panio_bme280_parse(panio_bme280_t *dev) {
  const uint8_t *humidity = &dev->rx[PANIO_BME280_HUMIDITY];
  dev->t1 = panio_u16_le(&dev->rx[0]);
  dev->t2 = (int16_t)panio_u16_le(&dev->rx[2]);
  dev->t3 = (int16_t)panio_u16_le(&dev->rx[4]);
  dev->p1 = panio_u16_le(&dev->rx[6]);
  for (uint8_t i = 0; i < 8; i++) dev->p2_9[i] = (int16_t)panio_u16_le(&dev->rx[8 + 2 * i]);
  dev->h1 = dev->rx[25];
  dev->h2 = (int16_t)panio_u16_le(&humidity[0]);
  dev->h3 = humidity[2];
  dev->h4 = (int16_t)((int8_t)humidity[3] * 16 + (humidity[4] & 0x0F));
  dev->h5 = (int16_t)((int8_t)humidity[5] * 16 + (humidity[4] >> 4));
  dev->h6 = (int8_t)humidity[6];
}

/* Register/value pairs. The chip ignores config writes unless it is asleep. */
static panio_err_t panio_bme280_sample(panio_bme280_t *dev, panio_bme280_op_t *op,
                                       const panio_ctx_t *ctx) {
  static const uint8_t start[] PANIO_PROGMEM = {
      0xF4, 0x00, /* ctrl_meas: sleep */
      0xF2, 0x01, /* ctrl_hum: humidity x1, latched by the next ctrl_meas write */
      0xF5, 0x40, /* config: 125 ms standby, filter off */
      0xF4, 0x27, /* ctrl_meas: temperature x1, pressure x1, normal mode */
  };
  PANIO_READ_FLASH(dev->tx, start, sizeof start);
  return panio_hal_i2c_write_async(dev->bus, dev->address, dev->tx, sizeof start, ctx->task_id,
                                   &op->err);
}

static panio_err_t panio_bme280_transfer(panio_bme280_t *dev, panio_bme280_op_t *op,
                                         const panio_ctx_t *ctx) {
  switch (op->step) {
    case 0:
      return panio_bme280_registers(dev, op, ctx, 0xD0, 0, 1);
    case 1:
      return panio_bme280_registers(dev, op, ctx, 0x88, 0, PANIO_BME280_HUMIDITY);
    case 2:
      return panio_bme280_registers(dev, op, ctx, 0xE1, PANIO_BME280_HUMIDITY, 7);
    default:
      return panio_bme280_sample(dev, op, ctx);
  }
}

static panio_poll_t panio_bme280_init(panio_bme280_t *dev, panio_bme280_op_t *op,
                                      const panio_ctx_t *ctx) {
  bool identified = op->step != 1 || op->err != PANIO_OK || dev->rx[0] == PANIO_BME280_CHIP_ID;
  bool healthy = op->err == PANIO_OK && identified;
  if (healthy && op->step < 4) {
    if (panio_bme280_start(op, panio_bme280_transfer(dev, op, ctx), ctx)) return PANIO_POLL_PENDING;
  } else if (healthy && op->step == 4) {
    op->step += 1;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 10); /* first conversion */
    return PANIO_POLL_PENDING;
  }
  if (op->step != 0) dev->tx[0] = 0;
  op->result.ok = op->err == PANIO_OK && identified;
  if (op->result.ok) {
    panio_bme280_parse(dev);
    dev->ready = true;
  } else {
    op->result.error = identified ? panio_i2c_error(op->err) : PANIO_SYM_wrong_chip_id;
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_bme280_read */
/* Bosch's integer compensation: unlike the floating-point one it keeps full precision on AVR, where
 * double is 32 bits wide. Products stand in for left shifts of values that can be negative. */
static int32_t panio_bme280_fine(const panio_bme280_t *dev, int32_t adc) {
  int32_t linear = (((adc >> 3) - (int32_t)dev->t1 * 2) * dev->t2) >> 11;
  int32_t offset = (adc >> 4) - (int32_t)dev->t1;
  return linear + ((((offset * offset) >> 12) * dev->t3) >> 14);
}

static float panio_bme280_pressure(const panio_bme280_t *dev, int32_t adc, int32_t fine) {
  const int16_t *p = dev->p2_9;
  int64_t t = (int64_t)fine - 128000;
  int64_t offset = t * t * p[4] + t * p[3] * 131072 + (int64_t)p[2] * 34359738368;
  int64_t gain = ((t * t * p[1]) >> 8) + t * p[0] * 4096;
  int64_t scale = ((140737488355328 + gain) * dev->p1) >> 33;
  if (scale == 0) return 0.0f;
  int64_t value = (((int64_t)1048576 - adc) * 2147483648 - offset) * 3125 / scale;
  int64_t square = ((int64_t)p[7] * (value >> 13) * (value >> 13)) >> 25;
  int64_t linear = ((int64_t)p[6] * value) >> 19;
  return (float)(((value + square + linear) >> 8) + (int64_t)p[5] * 16) / 256.0f;
}

static float panio_bme280_humidity(const panio_bme280_t *dev, int32_t adc, int32_t fine) {
  int32_t t = fine - 76800;
  int32_t offset = (adc * 16384 - (int32_t)dev->h4 * 1048576 - (int32_t)dev->h5 * t + 16384) >> 15;
  int32_t slope = (((t * dev->h6) >> 10) * (((t * dev->h3) >> 11) + 32768)) >> 10;
  int32_t value = offset * (((slope + 2097152) * dev->h2 + 8192) >> 14);
  value -= ((((value >> 15) * (value >> 15)) >> 7) * dev->h1) >> 4;
  if (value < 0) return 0.0f;
  if (value > 419430400) return 100.0f;
  return (float)(value >> 12) / 1024.0f;
}

static int32_t panio_bme280_adc20(const uint8_t *bytes) {
  return (int32_t)bytes[0] << 12 | (int32_t)bytes[1] << 4 | bytes[2] >> 4;
}

static panio_poll_t panio_bme280_read(panio_bme280_t *dev, panio_bme280_op_t *op,
                                      const panio_ctx_t *ctx) {
  bool starts = dev->ready && op->step == 0;
  if (starts) {
    panio_err_t status = panio_bme280_registers(dev, op, ctx, 0xF7, 0, 8);
    if (panio_bme280_start(op, status, ctx)) return PANIO_POLL_PENDING;
  }
  if (op->step != 0) dev->tx[0] = 0;
  op->reading.ok = dev->ready && op->err == PANIO_OK;
  if (!op->reading.ok) {
    op->reading.error = dev->ready ? panio_i2c_error(op->err) : PANIO_SYM_not_initialized;
    return PANIO_POLL_READY;
  }
  int32_t fine = panio_bme280_fine(dev, panio_bme280_adc20(&dev->rx[3]));
  int32_t humidity = (int32_t)dev->rx[6] << 8 | dev->rx[7];
  op->reading.value.temperatureC = (float)fine / 5120.0f;
  op->reading.value.pressurePa = panio_bme280_pressure(dev, panio_bme280_adc20(&dev->rx[0]), fine);
  op->reading.value.humidityPct = panio_bme280_humidity(dev, humidity, fine);
  return PANIO_POLL_READY;
}
