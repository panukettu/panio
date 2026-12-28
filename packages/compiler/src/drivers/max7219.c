/* @snippet panio_max7219_attach */
enum { PANIO_MAX7219_SPI_MODE = 0, PANIO_MAX7219_ROWS = 8 };

/* The HAL raises cs after each transfer, which latches it in all modules. */
static panio_err_t panio_max7219_attach(const panio_max7219_t *dev) {
  return panio_hal_spi_configure(dev->bus, dev->mosi, PANIO_PIN_NONE, dev->sck, dev->cs,
                                 dev->freq_hz, PANIO_MAX7219_SPI_MODE);
}

/* @snippet panio_max7219_set_row */
/* Bit 7 is the leftmost pixel. */
static void panio_max7219_set_row(panio_max7219_t *dev, uint8_t module, uint8_t row, uint8_t bits) {
  if (module >= dev->cascaded || row >= PANIO_MAX7219_ROWS) return;
  dev->rows[module * PANIO_MAX7219_ROWS + row] = bits;
}

/* @snippet panio_max7219_set_pixel */
static void panio_max7219_set_pixel(panio_max7219_t *dev, int16_t x, int16_t y, bool on) {
  if (x < 0 || y < 0 || x >= dev->cascaded * 8 || y >= PANIO_MAX7219_ROWS) return;
  uint8_t *bits = &dev->rows[(x >> 3) * PANIO_MAX7219_ROWS + y];
  uint8_t mask = (uint8_t)(0x80u >> (x & 7));
  *bits = on ? *bits | mask : *bits & (uint8_t)~mask;
}

/* @snippet panio_max7219_clear */
static void panio_max7219_clear(panio_max7219_t *dev) {
  memset(dev->rows, 0, (size_t)dev->cascaded * PANIO_MAX7219_ROWS);
}

/* @snippet panio_max7219_run */
/* The order in which init sends all registers. The other operations send a part of them. */
enum {
  PANIO_MAX7219_TEST = 0,
  PANIO_MAX7219_SCAN,
  PANIO_MAX7219_DECODE,
  PANIO_MAX7219_INTENSITY,
  PANIO_MAX7219_FIRST_ROW,
  PANIO_MAX7219_POWER = PANIO_MAX7219_FIRST_ROW + PANIO_MAX7219_ROWS,
  PANIO_MAX7219_ALL
};

static uint8_t panio_max7219_address(uint8_t item) {
  switch (item) {
    case PANIO_MAX7219_TEST:
      return 0x0F;
    case PANIO_MAX7219_SCAN:
      return 0x0B;
    case PANIO_MAX7219_DECODE:
      return 0x09;
    case PANIO_MAX7219_INTENSITY:
      return 0x0A;
    case PANIO_MAX7219_POWER:
      return 0x0C;
    default:
      return (uint8_t)(item - PANIO_MAX7219_FIRST_ROW + 1);
  }
}

static uint8_t panio_max7219_value(const panio_max7219_t *dev, uint8_t item, uint8_t module) {
  switch (item) {
    case PANIO_MAX7219_SCAN:
      return PANIO_MAX7219_ROWS - 1;
    case PANIO_MAX7219_TEST:
    case PANIO_MAX7219_DECODE:
      return 0;
    case PANIO_MAX7219_INTENSITY:
      return dev->intensity;
    case PANIO_MAX7219_POWER:
      return !dev->shutdown;
    default:
      return dev->rows[module * PANIO_MAX7219_ROWS + item - PANIO_MAX7219_FIRST_ROW];
  }
}

/* What goes out first moves on to the last module. */
static panio_err_t panio_max7219_send(panio_max7219_t *dev, panio_max7219_op_t *op, uint8_t item,
                                      const panio_ctx_t *ctx) {
#ifdef PANIO_MAX7219_SHARED_BUS
  panio_err_t configured = panio_max7219_attach(dev);
  if (configured != PANIO_OK) return configured;
#endif
  uint8_t *tx = dev->tx;
  for (uint8_t module = dev->cascaded; module-- > 0;) {
    *tx++ = panio_max7219_address(item);
    *tx++ = panio_max7219_value(dev, item, module);
  }
  return panio_hal_spi_write_async(dev->bus, dev->tx, (size_t)dev->cascaded * 2, ctx->task_id,
                                   &op->err);
}

static void panio_max7219_begin(panio_max7219_t *dev, panio_max7219_op_t *op, uint8_t first) {
  dev->busy = true;
  if (first == PANIO_MAX7219_TEST) dev->shutdown = false;
  if (first == PANIO_MAX7219_INTENSITY) dev->intensity = op->value > 15 ? 15 : op->value;
  if (first == PANIO_MAX7219_POWER) dev->shutdown = op->on;
  op->step = 1;
}

static panio_poll_t panio_max7219_run(panio_max7219_t *dev, panio_max7219_op_t *op, uint8_t first,
                                      uint8_t count, const panio_ctx_t *ctx) {
  if (op->step == 0) {
    if (dev->busy) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    panio_max7219_begin(dev, op, first);
  }
  if (op->err == PANIO_OK && op->step <= count) {
    panio_err_t status = panio_max7219_send(dev, op, (uint8_t)(first + op->step - 1), ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = op->err == PANIO_ERR_OVERRUN ? PANIO_SYM_overrun : PANIO_SYM_timeout;
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_max7219_init */
/* Registers keep their values through a reset of the MCU, so init sets all of them. */
static panio_poll_t panio_max7219_init(panio_max7219_t *dev, panio_max7219_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_max7219_run(dev, op, PANIO_MAX7219_TEST, PANIO_MAX7219_ALL, ctx);
}

/* @snippet panio_max7219_flush */
static panio_poll_t panio_max7219_flush(panio_max7219_t *dev, panio_max7219_op_t *op,
                                        const panio_ctx_t *ctx) {
  return panio_max7219_run(dev, op, PANIO_MAX7219_FIRST_ROW, PANIO_MAX7219_ROWS, ctx);
}

/* @snippet panio_max7219_set_intensity */
static panio_poll_t panio_max7219_set_intensity(panio_max7219_t *dev, panio_max7219_op_t *op,
                                                const panio_ctx_t *ctx) {
  return panio_max7219_run(dev, op, PANIO_MAX7219_INTENSITY, 1, ctx);
}

/* @snippet panio_max7219_set_shutdown */
static panio_poll_t panio_max7219_set_shutdown(panio_max7219_t *dev, panio_max7219_op_t *op,
                                               const panio_ctx_t *ctx) {
  return panio_max7219_run(dev, op, PANIO_MAX7219_POWER, 1, ctx);
}
