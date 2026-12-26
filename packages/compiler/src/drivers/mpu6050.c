/* @snippet panio_mpu6050_init */
static panio_err_t panio_mpu6050_setup(panio_mpu6050_t *dev, panio_mpu6050_op_t *op,
                                        const panio_ctx_t *ctx) {
  switch (op->step) {
    case 0:
      dev->ready = false;
      op->tx[0] = 0x75;
      return panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx, 1,
                                             ctx->task_id, &op->err);
    case 1:
      op->tx[0] = 0x6B;
      op->tx[1] = 1;
      break;
    case 3:
      op->tx[0] = 0x1B;
      op->tx[1] = dev->gyro_sel << 3;
      break;
    default:
      op->tx[0] = 0x1C;
      op->tx[1] = dev->accel_sel << 3;
      break;
  }
  return panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, 2, ctx->task_id, &op->err);
}

static panio_poll_t panio_mpu6050_init(panio_mpu6050_t *dev, panio_mpu6050_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (op->err == PANIO_OK && op->step < 5) {
    if (op->step == 1 && op->rx[0] != 0x68) {
      op->result.error = PANIO_SYM_wrong_chip_id;
      return PANIO_POLL_READY;
    }
    if (op->step == 2) {
      op->step++;
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 50);
      return PANIO_POLL_PENDING;
    }
    panio_err_t status = panio_mpu6050_setup(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->ready = op->err == PANIO_OK;
  op->result.ok = dev->ready;
  if (!dev->ready) op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_mpu6050_read */
static float panio_mpu6050_gyro(uint8_t select) {
  switch (select) {
    case 0: return 131.0f;
    case 1: return 65.5f;
    case 2: return 32.8f;
    default: return 16.4f;
  }
}

static panio_poll_t panio_mpu6050_read(const panio_mpu6050_t *dev, panio_mpu6050_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (!dev->ready && op->step == 0) {
    op->reading.error = PANIO_SYM_not_initialized;
    return PANIO_POLL_READY;
  }
  if (op->step == 0) {
    op->tx[0] = 0x3B;
    panio_err_t status = panio_hal_i2c_write_read_async(
        dev->bus, dev->address, op->tx, 1, op->rx, 14, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->reading.ok = op->err == PANIO_OK;
  if (!op->reading.ok) {
    op->reading.error = panio_i2c_error(op->err);
    return PANIO_POLL_READY;
  }
  float accel = (float)(16384u >> dev->accel_sel);
  float gyro = panio_mpu6050_gyro(dev->gyro_sel);
  op->reading.value.accelX = (int16_t)panio_i2c_word(op->rx) / accel;
  op->reading.value.accelY = (int16_t)panio_i2c_word(op->rx + 2) / accel;
  op->reading.value.accelZ = (int16_t)panio_i2c_word(op->rx + 4) / accel;
  op->reading.value.temperatureC = (int16_t)panio_i2c_word(op->rx + 6) / 340.0f + 36.53f;
  op->reading.value.gyroX = (int16_t)panio_i2c_word(op->rx + 8) / gyro;
  op->reading.value.gyroY = (int16_t)panio_i2c_word(op->rx + 10) / gyro;
  op->reading.value.gyroZ = (int16_t)panio_i2c_word(op->rx + 12) / gyro;
  return PANIO_POLL_READY;
}
