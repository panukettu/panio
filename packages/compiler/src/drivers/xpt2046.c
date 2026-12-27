/* @snippet panio_xpt2046_attach */
enum { PANIO_XPT2046_SPI_MODE = 0 };

static panio_err_t panio_xpt2046_configure(const panio_xpt2046_t *dev) {
  return panio_hal_spi_configure(dev->bus, dev->mosi, dev->miso, dev->sck, dev->cs, dev->freq_hz,
                                 PANIO_XPT2046_SPI_MODE);
}

static void panio_xpt2046_attach(const panio_xpt2046_t *dev) {
  panio_xpt2046_configure(dev);
  if (dev->irq == PANIO_PIN_NONE) return;
  panio_hal_gpio_configure(dev->irq, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
}

/* @snippet panio_xpt2046_read */
/* Z1, Z2, then three samples of X and of Y. The low bits of the Z commands disable PENIRQ, those of
 * the last command enable it again. */
static const uint8_t PANIO_XPT2046_COMMANDS[] PANIO_PROGMEM = {0xB1, 0xC1, 0xD0, 0xD0,
                                                               0xD0, 0x90, 0x90, 0x90};

static uint16_t panio_xpt2046_median(const uint16_t *samples) {
  bool rises = samples[0] < samples[1];
  uint16_t low = rises ? samples[0] : samples[1];
  uint16_t high = rises ? samples[1] : samples[0];
  if (samples[2] < low) return low;
  return samples[2] < high ? samples[2] : high;
}

static panio_err_t panio_xpt2046_convert(const panio_xpt2046_t *dev, panio_xpt2046_op_t *op,
                                         const panio_ctx_t *ctx) {
#ifdef PANIO_XPT2046_SHARED_BUS
  panio_err_t configured = panio_xpt2046_configure(dev);
  if (configured != PANIO_OK) return configured;
#endif
  op->tx[0] = PANIO_READ_U8(&PANIO_XPT2046_COMMANDS[op->step - 1]);
  op->tx[1] = 0;
  op->tx[2] = 0;
  return panio_hal_spi_transfer_async(dev->bus, op->tx, op->rx, 3, ctx->task_id, &op->err);
}

/* After a read that failed halfway PENIRQ may still be disabled, which looks like no touch. */
static bool panio_xpt2046_is_released(const panio_xpt2046_t *dev) {
  return dev->irq != PANIO_PIN_NONE && dev->irq_enabled && panio_hal_gpio_read(dev->irq);
}

static void panio_xpt2046_decode(const panio_xpt2046_t *dev, panio_xpt2046_op_t *op) {
  const uint16_t *samples = op->samples;
  op->result.value.pressure = (uint16_t)(samples[0] + 4095u - samples[1]);
  op->result.value.touched = op->result.value.pressure >= dev->threshold;
  if (!op->result.value.touched) return;
  op->result.value.rawX = panio_xpt2046_median(&samples[2]);
  op->result.value.rawY = panio_xpt2046_median(&samples[5]);
}

static panio_poll_t panio_xpt2046_read(panio_xpt2046_t *dev, panio_xpt2046_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (op->step == 0) {
    if (dev->busy) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    if (panio_xpt2046_is_released(dev)) {
      op->result.ok = true;
      return PANIO_POLL_READY;
    }
    dev->busy = true;
    dev->irq_enabled = false;
    op->step = 1;
  } else if (op->step > 1) {
    op->samples[op->step - 2] = (panio_i2c_word(&op->rx[1]) >> 3) & 0x0FFFu;
  }
  if (op->err == PANIO_OK && op->step <= sizeof PANIO_XPT2046_COMMANDS) {
    panio_err_t status = panio_xpt2046_convert(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (op->result.ok) {
    dev->irq_enabled = true;
    panio_xpt2046_decode(dev, op);
  } else {
    op->result.error = op->err == PANIO_ERR_OVERRUN ? PANIO_SYM_overrun : PANIO_SYM_timeout;
  }
  return PANIO_POLL_READY;
}
