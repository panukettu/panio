/* @snippet panio_gc9a01_attach */
enum { PANIO_SPI_MODE_0 = 0 };

static panio_err_t panio_gc9a01_configure(const panio_gc9a01_t *dev) {
  return panio_hal_spi_configure(dev->bus, dev->mosi, PANIO_PIN_NONE, dev->sck, dev->cs,
                                 dev->freq_hz, PANIO_SPI_MODE_0);
}

static void panio_gc9a01_attach(const panio_gc9a01_t *dev) {
  panio_gc9a01_configure(dev);
  panio_hal_gpio_configure(dev->dc, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  if (dev->rst == PANIO_PIN_NONE) return;
  panio_hal_gpio_configure(dev->rst, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
}

/* @snippet panio_gc9a01_run */
enum { PANIO_GC9A01_COMMAND = 0, PANIO_GC9A01_DATA, PANIO_GC9A01_SETTLE, PANIO_GC9A01_NEXT };

/* dc low selects the command register, dc high its data. */
static panio_err_t panio_gc9a01_write(panio_gc9a01_t *dev, panio_gc9a01_op_t *op,
                                      const panio_ctx_t *ctx) {
#ifdef PANIO_GC9A01_SHARED_BUS
  panio_err_t configured = panio_gc9a01_configure(dev);
  if (configured != PANIO_OK) return configured;
#endif
  bool is_data = op->phase == PANIO_GC9A01_DATA;
  const uint8_t *tx = is_data ? op->data : &dev->command;
  panio_hal_gpio_write(dev->dc, is_data);
  return panio_hal_spi_write_async(dev->bus, tx, is_data ? op->len : 1, ctx->task_id, &op->err);
}

/* Advances the loaded transfer. Returns true while the task has to wait. */
static bool panio_gc9a01_advance(panio_gc9a01_t *dev, panio_gc9a01_op_t *op,
                                 const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return false;
  if (op->phase == PANIO_GC9A01_DATA && op->len == 0) op->phase = PANIO_GC9A01_SETTLE;
  if (op->phase < PANIO_GC9A01_SETTLE) {
    panio_err_t status = panio_gc9a01_write(dev, op, ctx);
    return panio_i2c_retry(status, &op->phase, &op->retries, &op->err, ctx);
  }
  bool settles = op->phase == PANIO_GC9A01_SETTLE && op->settle_ms != 0;
  op->phase = PANIO_GC9A01_NEXT;
  if (settles) panio_rt_sleep_ms(ctx->rt, ctx->task_id, op->settle_ms);
  return settles;
}

/* phase COMMAND sends dev->command before the data, DATA continues with more of it. */
static void panio_gc9a01_load(panio_gc9a01_op_t *op, uint8_t phase, const uint8_t *data,
                              uint16_t len, uint8_t settle_ms) {
  op->phase = phase;
  op->data = data;
  op->len = len;
  op->settle_ms = settle_ms;
}

typedef bool (*panio_gc9a01_script_t)(panio_gc9a01_t *dev, panio_gc9a01_op_t *op);

/* script loads the transfer for op->step and returns false after the last one. */
static panio_poll_t panio_gc9a01_run(panio_gc9a01_t *dev, panio_gc9a01_op_t *op,
                                     const panio_ctx_t *ctx, panio_gc9a01_script_t script) {
  if (op->step == 0) {
    if (dev->busy) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    dev->busy = true;
    op->phase = PANIO_GC9A01_NEXT;
  }
  while (!panio_gc9a01_advance(dev, op, ctx)) {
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

/* @snippet panio_gc9a01_init */
enum { PANIO_GC9A01_DELAY = 0x80 };

/* The vendor's sequence, mostly undocumented: command, number of arguments, arguments. With
 * PANIO_GC9A01_DELAY, the milliseconds to wait follow them. */
static const uint8_t PANIO_GC9A01_INIT[] PANIO_PROGMEM = {
    0xEF, 0,
    0xEB, 1, 0x14,
    0xFE, 0, /* inter register enable 1 and 2 */
    0xEF, 0,
    0xEB, 1, 0x14,
    0x84, 1, 0x40,
    0x85, 1, 0xFF,
    0x86, 1, 0xFF,
    0x87, 1, 0xFF,
    0x88, 1, 0x0A,
    0x89, 1, 0x21,
    0x8A, 1, 0x00,
    0x8B, 1, 0x80,
    0x8C, 1, 0x01,
    0x8D, 1, 0x01,
    0x8E, 1, 0xFF,
    0x8F, 1, 0xFF,
    0xB6, 2, 0x00, 0x00,
    0x36, 1, 0x48, /* MX | BGR: top-left origin */
    0x3A, 1, 0x05, /* 16-bit color */
    0x90, 4, 0x08, 0x08, 0x08, 0x08,
    0xBD, 1, 0x06,
    0xBC, 1, 0x00,
    0xFF, 3, 0x60, 0x01, 0x04,
    0xC3, 1, 0x13, /* voltage regulators */
    0xC4, 1, 0x13,
    0xC9, 1, 0x22,
    0xBE, 1, 0x11,
    0xE1, 2, 0x10, 0x0E,
    0xDF, 3, 0x21, 0x0C, 0x02,
    0xF0, 6, 0x45, 0x09, 0x08, 0x08, 0x26, 0x2A, /* gamma */
    0xF1, 6, 0x43, 0x70, 0x72, 0x36, 0x37, 0x6F,
    0xF2, 6, 0x45, 0x09, 0x08, 0x08, 0x26, 0x2A,
    0xF3, 6, 0x43, 0x70, 0x72, 0x36, 0x37, 0x6F,
    0xED, 2, 0x1B, 0x0B,
    0xAE, 1, 0x77,
    0xCD, 1, 0x63,
    0x70, 9, 0x07, 0x07, 0x04, 0x0E, 0x0F, 0x09, 0x07, 0x08, 0x03,
    0xE8, 1, 0x34, /* frame rate */
    0x62, 12, 0x18, 0x0D, 0x71, 0xED, 0x70, 0x70, 0x18, 0x0F, 0x71, 0xEF, 0x70, 0x70,
    0x63, 12, 0x18, 0x11, 0x71, 0xF1, 0x70, 0x70, 0x18, 0x13, 0x71, 0xF3, 0x70, 0x70,
    0x64, 7, 0x28, 0x29, 0xF1, 0x01, 0xF1, 0x00, 0x07,
    0x66, 10, 0x3C, 0x00, 0xCD, 0x67, 0x45, 0x45, 0x10, 0x00, 0x00, 0x00,
    0x67, 10, 0x00, 0x3C, 0x00, 0x00, 0x00, 0x01, 0x54, 0x10, 0x32, 0x98,
    0x74, 7, 0x10, 0x85, 0x80, 0x00, 0x00, 0x4E, 0x00,
    0x98, 2, 0x3E, 0x07,
    0x35, 1, 0x00, /* tearing effect line on, for vertical blanking only */
    0x21, 0, /* IPS panels are inverted */
    0x11, PANIO_GC9A01_DELAY, 120, /* sleep out */
    0x29, PANIO_GC9A01_DELAY, 20,  /* display on */
};

static uint8_t panio_gc9a01_next(panio_gc9a01_op_t *op) {
  return PANIO_READ_U8(&PANIO_GC9A01_INIT[op->cursor++]);
}

/* dev->args carries the arguments out of flash, a few at a time. */
static bool panio_gc9a01_init_step(panio_gc9a01_t *dev, panio_gc9a01_op_t *op) {
  uint8_t phase = op->left == 0 ? PANIO_GC9A01_COMMAND : PANIO_GC9A01_DATA;
  if (phase == PANIO_GC9A01_COMMAND) {
    if (op->cursor == sizeof PANIO_GC9A01_INIT) return false;
    dev->command = panio_gc9a01_next(op);
    op->left = panio_gc9a01_next(op);
  }
  uint8_t len = op->left & ~PANIO_GC9A01_DELAY;
  if (len > sizeof dev->args) len = sizeof dev->args;
  for (uint8_t i = 0; i < len; i++) dev->args[i] = panio_gc9a01_next(op);
  op->left -= len;
  bool settles = op->left == PANIO_GC9A01_DELAY;
  if (settles) op->left = 0;
  panio_gc9a01_load(op, phase, dev->args, len, settles ? panio_gc9a01_next(op) : 0);
  return true;
}

static bool panio_gc9a01_init_script(panio_gc9a01_t *dev, panio_gc9a01_op_t *op) {
  if (op->step >= 2) return panio_gc9a01_init_step(dev, op);
  if (dev->rst == PANIO_PIN_NONE) return true;
  bool level = op->step == 1;
  panio_hal_gpio_write(dev->rst, level);
  panio_gc9a01_load(op, PANIO_GC9A01_SETTLE, NULL, 0, level ? 120 : 10);
  return true;
}

static panio_poll_t panio_gc9a01_init(panio_gc9a01_t *dev, panio_gc9a01_op_t *op,
                                      const panio_ctx_t *ctx) {
  return panio_gc9a01_run(dev, op, ctx, panio_gc9a01_init_script);
}

/* @snippet panio_gc9a01_flush */
/* Rows per transfer: other devices on the bus get their turn between two of them. */
enum { PANIO_GC9A01_ROWS = 16 };

/* The others retry once per tick, which a wait of 1 ms can end on too. */
#ifdef PANIO_GC9A01_SHARED_BUS
enum { PANIO_GC9A01_TURN_MS = 2 };
#else
enum { PANIO_GC9A01_TURN_MS = 0 };
#endif

static void panio_gc9a01_range(panio_gc9a01_t *dev, panio_gc9a01_op_t *op, uint8_t command,
                               int16_t size) {
  uint16_t last = (uint16_t)(size - 1);
  dev->command = command;
  dev->args[0] = 0;
  dev->args[1] = 0;
  dev->args[2] = (uint8_t)(last >> 8);
  dev->args[3] = (uint8_t)last;
  panio_gc9a01_load(op, PANIO_GC9A01_COMMAND, dev->args, 4, 0);
}

static bool panio_gc9a01_rows(const panio_canvas_t *c, panio_gc9a01_op_t *op) {
  int16_t first = (int16_t)((op->step - 3) * PANIO_GC9A01_ROWS);
  int16_t left = (int16_t)(c->height - first);
  if (left <= 0) return false;
  size_t stride = (size_t)c->width * 2;
  uint16_t rows = left < PANIO_GC9A01_ROWS ? (uint16_t)left : PANIO_GC9A01_ROWS;
  panio_gc9a01_load(op, PANIO_GC9A01_DATA, &c->data[(size_t)first * stride],
                    (uint16_t)(rows * stride), PANIO_GC9A01_TURN_MS);
  return true;
}

static bool panio_gc9a01_flush_script(panio_gc9a01_t *dev, panio_gc9a01_op_t *op) {
  if (op->step == 0) {
    panio_gc9a01_range(dev, op, 0x2A, dev->canvas.width);
  } else if (op->step == 1) {
    panio_gc9a01_range(dev, op, 0x2B, dev->canvas.height);
  } else if (op->step == 2) {
    dev->command = 0x2C;
    panio_gc9a01_load(op, PANIO_GC9A01_COMMAND, NULL, 0, 0);
  } else {
    return panio_gc9a01_rows(&dev->canvas, op);
  }
  return true;
}

static panio_poll_t panio_gc9a01_flush(panio_gc9a01_t *dev, panio_gc9a01_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_gc9a01_run(dev, op, ctx, panio_gc9a01_flush_script);
}
