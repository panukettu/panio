/* @snippet panio_adxl345_init */
/* Full resolution, then measuring at 100 Hz. The first sample takes 11.1 ms. */
static panio_poll_t panio_adxl345_init(panio_regs_t *dev, panio_regs_init_op_t *op,
                                       const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {
      {PANIO_REGS_EXPECT, 0x00, 0xE5}, {PANIO_REGS_WRITE, 0x31, 0x08},
      {PANIO_REGS_WRITE, 0x2D, 0x08},  {PANIO_REGS_WAIT, 12, 0},
      {PANIO_REGS_END}};
  return panio_regs_init(dev, op, script, NULL, ctx);
}

/* @snippet panio_adxl345_read */
static panio_poll_t panio_adxl345_read(panio_regs_t *dev, panio_adxl345_op_t *op,
                                       const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {{PANIO_REGS_READ, 0x32, 6},
                                                          {PANIO_REGS_END}};
  if (panio_regs_read(dev, &op->io, script, op->rx, ctx) == PANIO_POLL_PENDING) {
    return PANIO_POLL_PENDING;
  }
  op->reading.ok = panio_regs_finish(&op->io, &op->reading.error);
  if (!op->reading.ok) return PANIO_POLL_READY;
  op->reading.value.x = panio_regs_i16_le(&op->rx[0]) * 0.0039f;
  op->reading.value.y = panio_regs_i16_le(&op->rx[2]) * 0.0039f;
  op->reading.value.z = panio_regs_i16_le(&op->rx[4]) * 0.0039f;
  return PANIO_POLL_READY;
}

/* @snippet panio_qmc5883l_init */
/* Continuous at 200 Hz, 8 G, oversampling 512. */
static panio_poll_t panio_qmc5883l_init(panio_regs_t *dev, panio_regs_init_op_t *op,
                                        const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {{PANIO_REGS_WRITE, 0x0B, 0x01},
                                                          {PANIO_REGS_WRITE, 0x09, 0x1D},
                                                          {PANIO_REGS_WAIT, 10, 0},
                                                          {PANIO_REGS_END}};
  return panio_regs_init(dev, op, script, NULL, ctx);
}

/* @snippet panio_qmc5883l_read */
/* The status follows the data. OVL is set when an axis has left the range. */
enum { PANIO_QMC5883L_STATUS = 6, PANIO_QMC5883L_OVL = 0x02 };

static panio_poll_t panio_qmc5883l_read(panio_regs_t *dev, panio_qmc5883l_op_t *op,
                                        const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {{PANIO_REGS_READ, 0x00, 7},
                                                          {PANIO_REGS_END}};
  if (panio_regs_read(dev, &op->io, script, op->rx, ctx) == PANIO_POLL_PENDING) {
    return PANIO_POLL_PENDING;
  }
  op->reading.ok = panio_regs_finish(&op->io, &op->reading.error);
  if (!op->reading.ok) return PANIO_POLL_READY;
  if (op->rx[PANIO_QMC5883L_STATUS] & PANIO_QMC5883L_OVL) {
    op->reading.ok = false;
    op->reading.error = PANIO_SYM_sensor_error;
    return PANIO_POLL_READY;
  }
  op->reading.value.xUt = panio_regs_i16_le(&op->rx[0]) / 30.0f;
  op->reading.value.yUt = panio_regs_i16_le(&op->rx[2]) / 30.0f;
  op->reading.value.zUt = panio_regs_i16_le(&op->rx[4]) / 30.0f;
  return PANIO_POLL_READY;
}

/* @snippet panio_itg3205_init */
/* Clock from the X gyro's PLL, 2000 degrees/s, 256 Hz low-pass, 50 ms for the gyro to settle. */
static panio_poll_t panio_itg3205_init(panio_regs_t *dev, panio_regs_init_op_t *op,
                                       const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {{PANIO_REGS_WRITE, 0x3E, 0x01},
                                                          {PANIO_REGS_WRITE, 0x16, 0x18},
                                                          {PANIO_REGS_WAIT, 50, 0},
                                                          {PANIO_REGS_END}};
  return panio_regs_init(dev, op, script, NULL, ctx);
}

/* @snippet panio_itg3205_read */
static panio_poll_t panio_itg3205_read(panio_regs_t *dev, panio_itg3205_op_t *op,
                                       const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {{PANIO_REGS_READ, 0x1B, 8},
                                                          {PANIO_REGS_END}};
  if (panio_regs_read(dev, &op->io, script, op->rx, ctx) == PANIO_POLL_PENDING) {
    return PANIO_POLL_PENDING;
  }
  op->reading.ok = panio_regs_finish(&op->io, &op->reading.error);
  if (!op->reading.ok) return PANIO_POLL_READY;
  float temperature = (int16_t)panio_i2c_word(&op->rx[0]);
  op->reading.value.tempC = 35.0f + (temperature + 13200.0f) / 280.0f;
  op->reading.value.gx = (int16_t)panio_i2c_word(&op->rx[2]) / 14.375f;
  op->reading.value.gy = (int16_t)panio_i2c_word(&op->rx[4]) / 14.375f;
  op->reading.value.gz = (int16_t)panio_i2c_word(&op->rx[6]) / 14.375f;
  return PANIO_POLL_READY;
}

/* @snippet panio_bmp085_init */
enum { PANIO_BMP085_WORDS = 11 };

/* The datasheet's check of the transfer: no word is 0 or 0xFFFF. */
static bool panio_bmp085_is_calibrated(const panio_bmp085_t *dev) {
  for (uint8_t i = 0; i < PANIO_BMP085_WORDS; i++) {
    uint16_t word = panio_i2c_word(&dev->calibration[2 * i]);
    if (word == 0 || word == 0xFFFF) return false;
  }
  return true;
}

static panio_poll_t panio_bmp085_init(panio_bmp085_t *dev, panio_regs_init_op_t *op,
                                      const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {
      {PANIO_REGS_EXPECT, 0xD0, 0x55}, {PANIO_REGS_READ, 0xAA, 22}, {PANIO_REGS_END}};
  if (panio_regs_init(&dev->regs, op, script, dev->calibration, ctx) == PANIO_POLL_PENDING) {
    return PANIO_POLL_PENDING;
  }
  if (op->result.ok && !panio_bmp085_is_calibrated(dev)) {
    op->result.ok = false;
    op->result.error = PANIO_SYM_sensor_error;
    dev->regs.state = PANIO_REGS_UNINIT;
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_bmp085_read */
/* Bosch's integer compensation without oversampling. Products wrap around like in
 * @0xp/panio/std, which matters for a damaged calibration only. */
enum { PANIO_BMP085_AC1 = 0, PANIO_BMP085_AC2, PANIO_BMP085_AC3, PANIO_BMP085_AC4,
       PANIO_BMP085_AC5, PANIO_BMP085_AC6, PANIO_BMP085_B1, PANIO_BMP085_B2,
       PANIO_BMP085_MB, PANIO_BMP085_MC, PANIO_BMP085_MD };

static uint16_t panio_bmp085_word(const panio_bmp085_t *dev, uint8_t index) {
  return panio_i2c_word(&dev->calibration[2 * index]);
}

static int16_t panio_bmp085_signed(const panio_bmp085_t *dev, uint8_t index) {
  return (int16_t)panio_bmp085_word(dev, index);
}

static int32_t panio_bmp085_mul(int32_t a, int32_t b) {
  return (int32_t)((uint32_t)a * (uint32_t)b);
}

/* 160 per degree. */
static int32_t panio_bmp085_heat(const panio_bmp085_t *dev, int32_t raw) {
  int32_t difference = raw - (int32_t)panio_bmp085_word(dev, PANIO_BMP085_AC6);
  int32_t x1 = panio_bmp085_mul(difference, panio_bmp085_word(dev, PANIO_BMP085_AC5)) >> 15;
  int32_t divisor = x1 + panio_bmp085_signed(dev, PANIO_BMP085_MD);
  if (divisor == 0) return x1;
  return x1 + (int32_t)panio_bmp085_signed(dev, PANIO_BMP085_MC) * 2048 / divisor;
}

static uint32_t panio_bmp085_pressure(const panio_bmp085_t *dev, uint32_t raw, int32_t heat) {
  int32_t b6 = heat - 4000;
  int32_t square = panio_bmp085_mul(b6, b6) >> 12;
  int32_t x1 = panio_bmp085_mul(panio_bmp085_signed(dev, PANIO_BMP085_B2), square) >> 11;
  int32_t x2 = panio_bmp085_mul(panio_bmp085_signed(dev, PANIO_BMP085_AC2), b6) >> 11;
  int32_t b3 = ((int32_t)panio_bmp085_signed(dev, PANIO_BMP085_AC1) * 4 + x1 + x2 + 2) >> 2;
  x1 = panio_bmp085_mul(panio_bmp085_signed(dev, PANIO_BMP085_AC3), b6) >> 13;
  x2 = panio_bmp085_mul(panio_bmp085_signed(dev, PANIO_BMP085_B1), square) >> 16;
  uint32_t x3 = (uint32_t)(((x1 + x2 + 2) >> 2) + 32768);
  uint32_t b4 = (panio_bmp085_word(dev, PANIO_BMP085_AC4) * x3) >> 15;
  if (b4 == 0) return 0;
  uint32_t b7 = (raw - (uint32_t)b3) * 50000u;
  uint32_t p = b7 < 0x80000000u ? b7 * 2 / b4 : b7 / b4 * 2;
  x1 = (int32_t)p >> 8;
  x1 = panio_bmp085_mul(panio_bmp085_mul(x1, x1), 3038) >> 16;
  x2 = panio_bmp085_mul(-7357, (int32_t)p) >> 16;
  return p + (uint32_t)((x1 + x2 + 3791) >> 4);
}

/* A conversion takes up to 4.5 ms, and a wait may end 1 ms early. */
static panio_poll_t panio_bmp085_read(panio_bmp085_t *dev, panio_bmp085_op_t *op,
                                      const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {
      {PANIO_REGS_WRITE, 0xF4, 0x2E}, {PANIO_REGS_WAIT, 6, 0}, {PANIO_REGS_READ, 0xF6, 2},
      {PANIO_REGS_WRITE, 0xF4, 0x34}, {PANIO_REGS_WAIT, 6, 0}, {PANIO_REGS_READ, 0xF6, 3},
      {PANIO_REGS_END}};
  if (panio_regs_read(&dev->regs, &op->io, script, op->rx, ctx) == PANIO_POLL_PENDING) {
    return PANIO_POLL_PENDING;
  }
  op->reading.ok = panio_regs_finish(&op->io, &op->reading.error);
  if (!op->reading.ok) return PANIO_POLL_READY;
  int32_t heat = panio_bmp085_heat(dev, panio_i2c_word(&op->rx[0]));
  op->reading.value.temperatureC = (float)((heat + 8) >> 4) / 10.0f;
  op->reading.value.pressurePa = panio_bmp085_pressure(dev, panio_i2c_word(&op->rx[2]), heat);
  return PANIO_POLL_READY;
}
