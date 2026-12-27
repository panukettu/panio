/* @snippet panio_dev_load */
static void panio_dev_load(uint8_t *tx_buf, const uint8_t *tx, uint16_t len, bool in_flash) {
  if (in_flash) {
    PANIO_READ_FLASH(tx_buf, tx, len);
  } else {
    memcpy(tx_buf, tx, len);
  }
}

/* @snippet panio_i2c_dev_run */
/* The HAL works on the device's own buffers: the app's arrays may change during the transfer. */
static panio_err_t panio_i2c_dev_start(panio_i2c_dev_t *dev, panio_i2c_dev_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (dev->busy) return PANIO_ERR_BUSY;
  if (op->tx_len != 0) panio_dev_load(dev->tx_buf, op->tx, op->tx_len, op->tx_flash);
  panio_err_t status;
  if (op->rx_len == 0) {
    status = panio_hal_i2c_write_async(dev->bus, dev->address, dev->tx_buf, op->tx_len,
                                       ctx->task_id, &op->err);
  } else if (op->tx_len == 0) {
    status = panio_hal_i2c_read_async(dev->bus, dev->address, dev->rx_buf, op->rx_len,
                                      ctx->task_id, &op->err);
  } else {
    status = panio_hal_i2c_write_read_async(dev->bus, dev->address, dev->tx_buf, op->tx_len,
                                            dev->rx_buf, op->rx_len, ctx->task_id, &op->err);
  }
  dev->busy = status == PANIO_OK;
  return status;
}

static panio_poll_t panio_i2c_dev_run(panio_i2c_dev_t *dev, panio_i2c_dev_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->tx_len > dev->buf_cap || op->rx_len > dev->buf_cap) {
    op->result.error = PANIO_SYM_buffer_overflow;
    return PANIO_POLL_READY;
  }
  if (op->step != 0) {
    dev->busy = false;
  } else if (op->tx_len != 0 || op->rx_len != 0) {
    panio_err_t status = panio_i2c_dev_start(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = panio_i2c_error(op->err);
  } else if (op->rx_len != 0) {
    memcpy(op->rx, dev->rx_buf, op->rx_len);
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_i2c_dev_write */
static panio_poll_t panio_i2c_dev_write(panio_i2c_dev_t *dev, panio_i2c_dev_op_t *op,
                                        const panio_ctx_t *ctx) {
  return panio_i2c_dev_run(dev, op, ctx);
}

/* @snippet panio_i2c_dev_read */
static panio_poll_t panio_i2c_dev_read(panio_i2c_dev_t *dev, panio_i2c_dev_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_i2c_dev_run(dev, op, ctx);
}

/* @snippet panio_i2c_dev_write_read */
static panio_poll_t panio_i2c_dev_write_read(panio_i2c_dev_t *dev, panio_i2c_dev_op_t *op,
                                             const panio_ctx_t *ctx) {
  return panio_i2c_dev_run(dev, op, ctx);
}

/* @snippet panio_i2c_dev_read_reg */
/* Single registers need no device buffers: the operation holds the bytes. */
static panio_poll_t panio_i2c_dev_read_reg(const panio_i2c_dev_t *dev, panio_i2c_reg_op_t *op,
                                           const panio_ctx_t *ctx) {
  if (op->step == 0) {
    op->tx[0] = op->reg;
    panio_err_t status = panio_hal_i2c_write_read_async(
        dev->bus, dev->address, op->tx, 1, &op->byte.value, 1, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->byte.ok = op->err == PANIO_OK;
  if (!op->byte.ok) op->byte.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_i2c_dev_write_reg */
static panio_poll_t panio_i2c_dev_write_reg(const panio_i2c_dev_t *dev, panio_i2c_reg_op_t *op,
                                            const panio_ctx_t *ctx) {
  if (op->step == 0) {
    op->tx[0] = op->reg;
    op->tx[1] = op->value;
    panio_err_t status =
        panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, 2, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_spi_dev_init */
/* The HAL holds cs low for the length of each transfer. panio_spi_dev_run calls it on a shared bus
 * only. */
__attribute__((unused)) static panio_err_t panio_spi_dev_init(const panio_spi_dev_t *dev) {
  return panio_hal_spi_configure(dev->bus, dev->mosi, dev->miso, dev->sck, dev->cs, dev->freq_hz,
                                 dev->mode);
}

/* @snippet panio_spi_dev_run */
static panio_err_t panio_spi_dev_start(panio_spi_dev_t *dev, panio_spi_dev_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (dev->busy) return PANIO_ERR_BUSY;
#ifdef PANIO_SPI_DEV_SHARED_BUS
  panio_err_t configured = panio_spi_dev_init(dev);
  if (configured != PANIO_OK) return configured;
#endif
  panio_dev_load(dev->tx_buf, op->tx, op->len, op->tx_flash);
  panio_err_t status =
      op->rx == NULL
          ? panio_hal_spi_write_async(dev->bus, dev->tx_buf, op->len, ctx->task_id, &op->err)
          : panio_hal_spi_transfer_async(dev->bus, dev->tx_buf, dev->rx_buf, op->len, ctx->task_id,
                                         &op->err);
  dev->busy = status == PANIO_OK;
  return status;
}

static panio_poll_t panio_spi_dev_run(panio_spi_dev_t *dev, panio_spi_dev_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->len > dev->buf_cap) {
    op->result.error = PANIO_SYM_buffer_overflow;
    return PANIO_POLL_READY;
  }
  if (op->step != 0) {
    dev->busy = false;
  } else if (op->len != 0) {
    panio_err_t status = panio_spi_dev_start(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = op->err == PANIO_ERR_OVERRUN ? PANIO_SYM_overrun : PANIO_SYM_timeout;
  } else if (op->rx != NULL && op->len != 0) {
    memcpy(op->rx, dev->rx_buf, op->len);
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_spi_dev_write */
static panio_poll_t panio_spi_dev_write(panio_spi_dev_t *dev, panio_spi_dev_op_t *op,
                                        const panio_ctx_t *ctx) {
  return panio_spi_dev_run(dev, op, ctx);
}

/* @snippet panio_spi_dev_transfer */
static panio_poll_t panio_spi_dev_transfer(panio_spi_dev_t *dev, panio_spi_dev_op_t *op,
                                           const panio_ctx_t *ctx) {
  return panio_spi_dev_run(dev, op, ctx);
}
