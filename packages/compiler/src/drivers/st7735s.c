/* @snippet panio_st7735s_attach */
enum { PANIO_ST7735S_SPI_MODE = 0 };

static panio_err_t panio_st7735s_configure(const panio_st7735s_t *dev) {
  return panio_hal_spi_configure(dev->bus, dev->mosi, PANIO_PIN_NONE, dev->sck, dev->cs,
                                 dev->freq_hz, PANIO_ST7735S_SPI_MODE);
}

static void panio_st7735s_attach(const panio_st7735s_t *dev) {
  panio_st7735s_configure(dev);
  panio_hal_gpio_configure(dev->dc, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  if (dev->rst == PANIO_PIN_NONE) return;
  panio_hal_gpio_configure(dev->rst, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
}

/* @snippet panio_st7735s_run */
enum { PANIO_ST7735S_COMMAND = 0, PANIO_ST7735S_DATA, PANIO_ST7735S_SETTLE, PANIO_ST7735S_NEXT };

/* dc low selects the command register, dc high its data. */
static panio_err_t panio_st7735s_write(panio_st7735s_t *dev, panio_st7735s_op_t *op,
                                       const panio_ctx_t *ctx) {
#ifdef PANIO_ST7735S_SHARED_BUS
  panio_err_t configured = panio_st7735s_configure(dev);
  if (configured != PANIO_OK) return configured;
#endif
  bool is_data = op->phase == PANIO_ST7735S_DATA;
  const uint8_t *tx = is_data ? op->data : &dev->command;
  panio_hal_gpio_write(dev->dc, is_data);
  return panio_hal_spi_write_async(dev->bus, tx, is_data ? op->len : 1, ctx->task_id, &op->err);
}

/* Advances the loaded transfer. Returns true while the task has to wait. */
static bool panio_st7735s_advance(panio_st7735s_t *dev, panio_st7735s_op_t *op,
                                  const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return false;
  if (op->phase == PANIO_ST7735S_DATA && op->len == 0) op->phase = PANIO_ST7735S_SETTLE;
  if (op->phase < PANIO_ST7735S_SETTLE) {
    panio_err_t status = panio_st7735s_write(dev, op, ctx);
    return panio_i2c_retry(status, &op->phase, &op->retries, &op->err, ctx);
  }
  bool settles = op->phase == PANIO_ST7735S_SETTLE && op->settle_ms != 0;
  op->phase = PANIO_ST7735S_NEXT;
  if (settles) panio_rt_sleep_ms(ctx->rt, ctx->task_id, op->settle_ms);
  return settles;
}

/* phase COMMAND sends dev->command before the data, DATA continues with more of it. */
static void panio_st7735s_load(panio_st7735s_op_t *op, uint8_t phase, const uint8_t *data,
                               uint16_t len, uint8_t settle_ms) {
  op->phase = phase;
  op->data = data;
  op->len = len;
  op->settle_ms = settle_ms;
}

typedef bool (*panio_st7735s_script_t)(panio_st7735s_t *dev, panio_st7735s_op_t *op);

/* script loads the transfer for op->step and returns false after the last one. */
static panio_poll_t panio_st7735s_run(panio_st7735s_t *dev, panio_st7735s_op_t *op,
                                      const panio_ctx_t *ctx, panio_st7735s_script_t script) {
  if (op->step == 0) {
    if (dev->busy) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    dev->busy = true;
    op->phase = PANIO_ST7735S_NEXT;
  }
  while (!panio_st7735s_advance(dev, op, ctx)) {
    if (op->err != PANIO_OK || !script(dev, op)) {
      dev->busy = false;
      op->result.ok = op->err == PANIO_OK;
      if (!op->result.ok) {
        op->result.error = op->err == PANIO_ERR_OVERRUN ? PANIO_SYM_overrun : PANIO_SYM_timeout;
      }
      return PANIO_POLL_READY;
    }
    op->step += 1;
  }
  return PANIO_POLL_PENDING;
}

/* @snippet panio_st7735s_init */
enum { PANIO_ST7735S_DELAY = 0x80, PANIO_ST7735S_MADCTL = 0x36, PANIO_ST7735S_BGR = 0x08 };

/* Command, number of arguments, arguments. With PANIO_ST7735S_DELAY, the milliseconds to wait
 * follow them. */
static const uint8_t PANIO_ST7735S_INIT[] PANIO_PROGMEM = {
    0x01, PANIO_ST7735S_DELAY, 150, /* software reset */
    0x11, PANIO_ST7735S_DELAY, 120, /* sleep out */
    0xB1, 3, 0x01, 0x2C, 0x2D, /* frame rate: normal, idle and partial mode */
    0xB2, 3, 0x01, 0x2C, 0x2D,
    0xB3, 6, 0x01, 0x2C, 0x2D, 0x01, 0x2C, 0x2D,
    0xB4, 1, 0x07, /* no inversion */
    0xC0, 3, 0xA2, 0x02, 0x84, /* power */
    0xC1, 1, 0xC5,
    0xC2, 2, 0x0A, 0x00,
    0xC3, 2, 0x8A, 0x2A,
    0xC4, 2, 0x8A, 0xEE,
    0xC5, 1, 0x0E, /* VCOM */
    0x20, 0,
    PANIO_ST7735S_MADCTL, 1, 0xC0, /* MY | MX: top-left origin */
    0x3A, 1, 0x05, /* 16-bit color */
    0xE0, 16, 0x02, 0x1C, 0x07, 0x12, 0x37, 0x32, 0x29, 0x2D, /* gamma */
              0x29, 0x25, 0x2B, 0x39, 0x00, 0x01, 0x03, 0x10,
    0xE1, 16, 0x03, 0x1D, 0x07, 0x06, 0x2E, 0x2C, 0x29, 0x2D,
              0x2E, 0x2E, 0x37, 0x3F, 0x00, 0x00, 0x02, 0x10,
    0x13, PANIO_ST7735S_DELAY, 10,  /* normal display mode */
    0x29, PANIO_ST7735S_DELAY, 100, /* display on */
};

static uint8_t panio_st7735s_next(panio_st7735s_op_t *op) {
  return PANIO_READ_U8(&PANIO_ST7735S_INIT[op->cursor++]);
}

/* dev->args carries the arguments out of flash, a few at a time. */
static bool panio_st7735s_init_step(panio_st7735s_t *dev, panio_st7735s_op_t *op) {
  uint8_t phase = op->left == 0 ? PANIO_ST7735S_COMMAND : PANIO_ST7735S_DATA;
  if (phase == PANIO_ST7735S_COMMAND) {
    if (op->cursor == sizeof PANIO_ST7735S_INIT) return false;
    dev->command = panio_st7735s_next(op);
    op->left = panio_st7735s_next(op);
  }
  uint8_t len = op->left & ~PANIO_ST7735S_DELAY;
  if (len > sizeof dev->args) len = sizeof dev->args;
  for (uint8_t i = 0; i < len; i++) dev->args[i] = panio_st7735s_next(op);
  if (dev->command == PANIO_ST7735S_MADCTL && dev->bgr) dev->args[0] |= PANIO_ST7735S_BGR;
  op->left -= len;
  bool settles = op->left == PANIO_ST7735S_DELAY;
  if (settles) op->left = 0;
  panio_st7735s_load(op, phase, dev->args, len, settles ? panio_st7735s_next(op) : 0);
  return true;
}

static bool panio_st7735s_init_script(panio_st7735s_t *dev, panio_st7735s_op_t *op) {
  if (op->step >= 2) return panio_st7735s_init_step(dev, op);
  if (dev->rst == PANIO_PIN_NONE) return true;
  bool level = op->step == 1;
  panio_hal_gpio_write(dev->rst, level);
  panio_st7735s_load(op, PANIO_ST7735S_SETTLE, NULL, 0, level ? 120 : 10);
  return true;
}

static panio_poll_t panio_st7735s_init(panio_st7735s_t *dev, panio_st7735s_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_st7735s_run(dev, op, ctx, panio_st7735s_init_script);
}

/* @snippet panio_st7735s_flush */
/* Rows per transfer: other devices on the bus get their turn between two of them. */
enum { PANIO_ST7735S_ROWS = 16 };

static void panio_st7735s_range(panio_st7735s_t *dev, panio_st7735s_op_t *op, uint8_t command,
                                uint8_t first, int16_t size) {
  uint16_t last = (uint16_t)(first + size - 1);
  dev->command = command;
  dev->args[0] = 0;
  dev->args[1] = first;
  dev->args[2] = (uint8_t)(last >> 8);
  dev->args[3] = (uint8_t)last;
  panio_st7735s_load(op, PANIO_ST7735S_COMMAND, dev->args, 4, 0);
}

static bool panio_st7735s_rows(const panio_canvas_t *c, panio_st7735s_op_t *op) {
  uint16_t first = (uint16_t)((op->step - 3u) * PANIO_ST7735S_ROWS);
  if (c->height <= 0 || first >= (uint16_t)c->height) return false;
  uint16_t left = (uint16_t)c->height - first;
  size_t stride = (size_t)c->width * 2;
  uint16_t rows = left < PANIO_ST7735S_ROWS ? left : PANIO_ST7735S_ROWS;
  panio_st7735s_load(op, PANIO_ST7735S_DATA, &c->data[(size_t)first * stride],
                     (uint16_t)(rows * stride), 0);
  return true;
}

static bool panio_st7735s_flush_script(panio_st7735s_t *dev, panio_st7735s_op_t *op) {
  if (op->step == 0) {
    panio_st7735s_range(dev, op, 0x2A, dev->x_offset, dev->canvas.width);
  } else if (op->step == 1) {
    panio_st7735s_range(dev, op, 0x2B, dev->y_offset, dev->canvas.height);
  } else if (op->step == 2) {
    dev->command = 0x2C;
    panio_st7735s_load(op, PANIO_ST7735S_COMMAND, NULL, 0, 0);
  } else {
    return panio_st7735s_rows(&dev->canvas, op);
  }
  return true;
}

static panio_poll_t panio_st7735s_flush(panio_st7735s_t *dev, panio_st7735s_op_t *op,
                                        const panio_ctx_t *ctx) {
  return panio_st7735s_run(dev, op, ctx, panio_st7735s_flush_script);
}
