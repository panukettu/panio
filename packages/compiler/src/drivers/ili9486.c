/* @snippet panio_ili9486_attach */
static panio_err_t panio_ili9486_configure(const panio_ili9486_t *dev) {
  return panio_hal_spi_configure(dev->bus, dev->mosi, PANIO_PIN_NONE, dev->sck, dev->cs,
                                 dev->freq_hz, 0);
}

static void panio_ili9486_attach(const panio_ili9486_t *dev) {
  panio_ili9486_configure(dev);
  panio_hal_gpio_configure(dev->dc, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  if (dev->rst == PANIO_PIN_NONE) return;
  panio_hal_gpio_configure(dev->rst, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
}

/* @snippet panio_ili9486_run */
enum { PANIO_ILI9486_COMMAND = 0, PANIO_ILI9486_DATA, PANIO_ILI9486_SETTLE, PANIO_ILI9486_NEXT };

/* dc low selects the command register, dc high its data. */
static panio_err_t panio_ili9486_write(panio_ili9486_t *dev, panio_ili9486_op_t *op,
                                       const panio_ctx_t *ctx) {
#ifdef PANIO_ILI9486_SHARED_BUS
  panio_err_t configured = panio_ili9486_configure(dev);
  if (configured != PANIO_OK) return configured;
#endif
  bool is_data = op->phase == PANIO_ILI9486_DATA;
  const uint8_t *tx = is_data ? op->data : &dev->command;
  panio_hal_gpio_write(dev->dc, is_data);
  return panio_hal_spi_write_async(dev->bus, tx, is_data ? op->len : 1, ctx->task_id, &op->err);
}

/* Advances the loaded transfer. Returns true while the task has to wait. */
static bool panio_ili9486_advance(panio_ili9486_t *dev, panio_ili9486_op_t *op,
                                  const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return false;
  if (op->phase == PANIO_ILI9486_DATA && op->len == 0) op->phase = PANIO_ILI9486_SETTLE;
  if (op->phase < PANIO_ILI9486_SETTLE) {
    panio_err_t status = panio_ili9486_write(dev, op, ctx);
    return panio_i2c_retry(status, &op->phase, &op->retries, &op->err, ctx);
  }
  bool settles = op->phase == PANIO_ILI9486_SETTLE && op->settle_ms != 0;
  op->phase = PANIO_ILI9486_NEXT;
  if (settles) panio_rt_sleep_ms(ctx->rt, ctx->task_id, op->settle_ms);
  return settles;
}

/* phase COMMAND sends dev->command before the data, DATA continues with more of it. */
static void panio_ili9486_load(panio_ili9486_op_t *op, uint8_t phase, const uint8_t *data,
                               uint16_t len, uint8_t settle_ms) {
  op->phase = phase;
  op->data = data;
  op->len = len;
  op->settle_ms = settle_ms;
}

typedef bool (*panio_ili9486_script_t)(panio_ili9486_t *dev, panio_ili9486_op_t *op);

/* script loads the transfer for op->step and returns false after the last one. */
static panio_poll_t panio_ili9486_run(panio_ili9486_t *dev, panio_ili9486_op_t *op,
                                      const panio_ctx_t *ctx, panio_ili9486_script_t script) {
  if (op->step == 0) {
    if (dev->busy) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    dev->busy = true;
    op->phase = PANIO_ILI9486_NEXT;
  }
  while (!panio_ili9486_advance(dev, op, ctx)) {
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

/* @snippet panio_ili9486_init */
enum { PANIO_ILI9486_DELAY = 0x80 };

/* Command, number of arguments, arguments. With PANIO_ILI9486_DELAY, the milliseconds to wait
 * follow them. */
static const uint8_t PANIO_ILI9486_INIT[] PANIO_PROGMEM = {
    0x01, PANIO_ILI9486_DELAY, 120, /* software reset */
    0x11, PANIO_ILI9486_DELAY, 120, /* sleep out */
    0x3A, 1, 0x55, /* 16-bit color */
    0xC0, 2, 0x0E, 0x0E, /* power */
    0xC1, 2, 0x41, 0x00,
    0xC2, 1, 0x55,
    0xC5, 4, 0x00, 0x00, 0x00, 0x00, /* VCOM */
    0x36, 1, 0x48, /* MX | BGR: top-left origin */
    0xB1, 2, 0xA0, 0x11, /* 62 Hz */
    0xB4, 1, 0x02, /* 2-dot inversion */
    0xB6, 3, 0x02, 0x02, 0x3B, /* 480 lines */
    0xE0, 15, 0x0F, 0x1F, 0x1C, 0x0C, 0x0F, 0x08, 0x48, 0x98,
    0x37, 0x0A, 0x13, 0x04, 0x11, 0x0D, 0x00,
    0xE1, 15, 0x0F, 0x32, 0x2E, 0x0B, 0x0D, 0x05, 0x47, 0x75,
    0x37, 0x06, 0x10, 0x03, 0x24, 0x20, 0x00,
    0x29, PANIO_ILI9486_DELAY, 20, /* display on */
};

static uint8_t panio_ili9486_next(panio_ili9486_op_t *op) {
  return PANIO_READ_U8(&PANIO_ILI9486_INIT[op->cursor++]);
}

/* dev->args carries the arguments out of flash, a few at a time. */
static bool panio_ili9486_init_step(panio_ili9486_t *dev, panio_ili9486_op_t *op) {
  uint8_t phase = op->left == 0 ? PANIO_ILI9486_COMMAND : PANIO_ILI9486_DATA;
  if (phase == PANIO_ILI9486_COMMAND) {
    if (op->cursor == sizeof PANIO_ILI9486_INIT) return false;
    dev->command = panio_ili9486_next(op);
    op->left = panio_ili9486_next(op);
  }
  uint8_t len = op->left & ~PANIO_ILI9486_DELAY;
  if (len > sizeof dev->args) len = sizeof dev->args;
  for (uint8_t i = 0; i < len; i++) dev->args[i] = panio_ili9486_next(op);
  op->left -= len;
  bool settles = op->left == PANIO_ILI9486_DELAY;
  if (settles) op->left = 0;
  panio_ili9486_load(op, phase, dev->args, len, settles ? panio_ili9486_next(op) : 0);
  return true;
}

static bool panio_ili9486_init_script(panio_ili9486_t *dev, panio_ili9486_op_t *op) {
  if (op->step >= 2) return panio_ili9486_init_step(dev, op);
  if (dev->rst == PANIO_PIN_NONE) return true;
  bool level = op->step == 1;
  panio_hal_gpio_write(dev->rst, level);
  panio_ili9486_load(op, PANIO_ILI9486_SETTLE, NULL, 0, level ? 120 : 10);
  return true;
}

static panio_poll_t panio_ili9486_init(panio_ili9486_t *dev, panio_ili9486_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_ili9486_run(dev, op, ctx, panio_ili9486_init_script);
}

/* @snippet panio_ili9486_flush_region */
/* Rows per transfer: other devices on the bus get their turn between two of them. */
enum { PANIO_ILI9486_ROWS = 8 };

static void panio_ili9486_range(panio_ili9486_t *dev, panio_ili9486_op_t *op, uint8_t command,
                                uint16_t first, int16_t size) {
  uint16_t last = (uint16_t)(first + (uint16_t)size - 1u);
  dev->command = command;
  dev->args[0] = (uint8_t)(first >> 8);
  dev->args[1] = (uint8_t)first;
  dev->args[2] = (uint8_t)(last >> 8);
  dev->args[3] = (uint8_t)last;
  panio_ili9486_load(op, PANIO_ILI9486_COMMAND, dev->args, 4, 0);
}

static bool panio_ili9486_rows(const panio_canvas_t *c, panio_ili9486_op_t *op) {
  int16_t first = (int16_t)((op->step - 3) * PANIO_ILI9486_ROWS);
  int16_t left = (int16_t)(c->height - first);
  if (left <= 0) return false;
  size_t stride = (size_t)c->width * 2;
  uint16_t rows = left < PANIO_ILI9486_ROWS ? (uint16_t)left : PANIO_ILI9486_ROWS;
  panio_ili9486_load(op, PANIO_ILI9486_DATA, &c->data[(size_t)first * stride],
                     (uint16_t)(rows * stride), 0);
  return true;
}

static bool panio_ili9486_flush_script(panio_ili9486_t *dev, panio_ili9486_op_t *op) {
  if (op->step == 0) {
    panio_ili9486_range(dev, op, 0x2A, op->x, dev->canvas.width);
  } else if (op->step == 1) {
    panio_ili9486_range(dev, op, 0x2B, op->y, dev->canvas.height);
  } else if (op->step == 2) {
    dev->command = 0x2C;
    panio_ili9486_load(op, PANIO_ILI9486_COMMAND, NULL, 0, 0);
  } else {
    return panio_ili9486_rows(&dev->canvas, op);
  }
  return true;
}

/* Draws the canvas with its top left corner at op->x and op->y of the panel. */
static panio_poll_t panio_ili9486_flush_region(panio_ili9486_t *dev, panio_ili9486_op_t *op,
                                               const panio_ctx_t *ctx) {
  return panio_ili9486_run(dev, op, ctx, panio_ili9486_flush_script);
}

/* @snippet panio_ili9486_flush */
static panio_poll_t panio_ili9486_flush(panio_ili9486_t *dev, panio_ili9486_op_t *op,
                                        const panio_ctx_t *ctx) {
  op->x = 0;
  op->y = 0;
  return panio_ili9486_flush_region(dev, op, ctx);
}
