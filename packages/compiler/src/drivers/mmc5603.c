/* @snippet panio_mmc5603_read */
/* The first read checks the chip and magnetizes the sensor. Each _WAIT follows a command. */
enum {
  PANIO_MMC5603_START = 0,
  PANIO_MMC5603_PROBE,
  PANIO_MMC5603_SET,
  PANIO_MMC5603_SET_WAIT,
  PANIO_MMC5603_MEASURE,
  PANIO_MMC5603_MEASURE_WAIT,
  PANIO_MMC5603_STATUS,
  PANIO_MMC5603_FIELD,
  PANIO_MMC5603_DONE
};
enum { PANIO_MMC5603_PRODUCT_ID = 0x10, PANIO_MMC5603_MEASURED = 0x40, PANIO_MMC5603_POLLS = 10 };

static panio_err_t panio_mmc5603_registers(const panio_mmc5603_t *dev, panio_mmc5603_op_t *op,
                                           uint8_t reg, uint8_t len, const panio_ctx_t *ctx) {
  op->tx[0] = reg;
  return panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx, len,
                                        ctx->task_id, &op->err);
}

static panio_err_t panio_mmc5603_transfer(const panio_mmc5603_t *dev, panio_mmc5603_op_t *op,
                                          const panio_ctx_t *ctx) {
  if (op->step == PANIO_MMC5603_PROBE) return panio_mmc5603_registers(dev, op, 0x39, 1, ctx);
  if (op->step == PANIO_MMC5603_STATUS) return panio_mmc5603_registers(dev, op, 0x18, 1, ctx);
  if (op->step == PANIO_MMC5603_FIELD) return panio_mmc5603_registers(dev, op, 0x00, 9, ctx);
  op->tx[0] = 0x1B;
  op->tx[1] = op->step == PANIO_MMC5603_SET ? 0x08 : 0x01;
  return panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, 2, ctx->task_id, &op->err);
}

/* Returns the milliseconds to wait before the next transfer. */
static uint8_t panio_mmc5603_wait(const panio_mmc5603_t *dev, panio_mmc5603_op_t *op) {
  if (op->step == PANIO_MMC5603_START) return dev->busy;
  if (op->err != PANIO_OK) return 0;
  if (op->step == PANIO_MMC5603_SET_WAIT || op->step == PANIO_MMC5603_MEASURE_WAIT) {
    op->step += 1;
    return op->step == PANIO_MMC5603_MEASURE ? 1 : 7;
  }
  if (op->step != PANIO_MMC5603_FIELD || (op->rx[0] & PANIO_MMC5603_MEASURED)) return 0;
  if (op->polls == PANIO_MMC5603_POLLS) {
    op->err = PANIO_ERR_TIMEOUT;
    return 0;
  }
  op->polls += 1;
  op->step = PANIO_MMC5603_STATUS;
  return 5;
}

/* 20 bits around 2^19, 0.0625 mG each. The low four bits of all axes follow the high ones. */
static float panio_mmc5603_field(const uint8_t *rx, uint8_t axis) {
  uint32_t raw = (uint32_t)panio_i2c_word(&rx[2 * axis]) << 4 | rx[6 + axis] >> 4;
  return (float)((int32_t)raw - 524288) * 0.00625f;
}

static panio_poll_t panio_mmc5603_read(panio_mmc5603_t *dev, panio_mmc5603_op_t *op,
                                       const panio_ctx_t *ctx) {
  uint8_t wait = panio_mmc5603_wait(dev, op);
  if (wait != 0) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, wait);
    return PANIO_POLL_PENDING;
  }
  if (op->step == PANIO_MMC5603_START) {
    dev->busy = true;
    op->step = dev->ready ? PANIO_MMC5603_MEASURE : PANIO_MMC5603_PROBE;
  }
  bool is_known = op->step != PANIO_MMC5603_SET || op->rx[0] == PANIO_MMC5603_PRODUCT_ID;
  if (op->err == PANIO_OK && is_known && op->step < PANIO_MMC5603_DONE) {
    panio_err_t status = panio_mmc5603_transfer(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->busy = false;
  dev->ready = op->err == PANIO_OK && is_known;
  op->result.ok = dev->ready;
  if (op->err != PANIO_OK) {
    op->result.error = panio_i2c_error(op->err);
  } else if (!is_known) {
    op->result.error = PANIO_SYM_wrong_chip_id;
  } else {
    op->result.value.xUt = panio_mmc5603_field(op->rx, 0);
    op->result.value.yUt = panio_mmc5603_field(op->rx, 1);
    op->result.value.zUt = panio_mmc5603_field(op->rx, 2);
  }
  return PANIO_POLL_READY;
}
