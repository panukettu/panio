/* @snippet panio_ssd1680_attach */
static panio_err_t panio_ssd1680_configure(const panio_ssd1680_t *dev) {
  return panio_hal_spi_configure(dev->bus, dev->mosi, PANIO_PIN_NONE, dev->sck, dev->cs,
                                 dev->freq_hz, 0);
}

static void panio_ssd1680_attach(const panio_ssd1680_t *dev) {
  panio_ssd1680_configure(dev);
  panio_hal_gpio_configure(dev->busy_pin, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_configure(dev->dc, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  if (dev->rst == PANIO_PIN_NONE) return;
  panio_hal_gpio_configure(dev->rst, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
}

/* @snippet panio_ssd1680_run */
enum {
  PANIO_SSD1680_COMMAND = 0,
  PANIO_SSD1680_DATA,
  PANIO_SSD1680_SETTLE,
  PANIO_SSD1680_BUSY,
  PANIO_SSD1680_NEXT
};
/* The panel gets 5 s to finish what keeps it busy. */
enum { PANIO_SSD1680_POLL_MS = 5, PANIO_SSD1680_POLLS = 1000 };

/* dc low selects the command register, dc high its data. */
static panio_err_t panio_ssd1680_write(panio_ssd1680_t *dev, panio_ssd1680_op_t *op,
                                       const panio_ctx_t *ctx) {
#ifdef PANIO_SSD1680_SHARED_BUS
  panio_err_t configured = panio_ssd1680_configure(dev);
  if (configured != PANIO_OK) return configured;
#endif
  bool is_data = op->phase == PANIO_SSD1680_DATA;
  const uint8_t *tx = is_data ? op->data : &dev->command;
  panio_hal_gpio_write(dev->dc, is_data);
  return panio_hal_spi_write_async(dev->bus, tx, is_data ? op->len : 1, ctx->task_id, &op->err);
}

/* Returns true while the task has to wait for the panel. */
static bool panio_ssd1680_is_busy(const panio_ssd1680_t *dev, panio_ssd1680_op_t *op,
                                  const panio_ctx_t *ctx) {
  if (op->polls == 0 || !panio_hal_gpio_read(dev->busy_pin)) return false;
  op->polls -= 1;
  if (op->polls == 0) {
    op->err = PANIO_ERR_TIMEOUT;
    return false;
  }
  panio_rt_sleep_ms(ctx->rt, ctx->task_id, PANIO_SSD1680_POLL_MS);
  return true;
}

/* Advances the loaded transfer. Returns true while the task has to wait. */
static bool panio_ssd1680_advance(panio_ssd1680_t *dev, panio_ssd1680_op_t *op,
                                  const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return false;
  if (op->phase == PANIO_SSD1680_DATA && op->len == 0) op->phase = PANIO_SSD1680_SETTLE;
  if (op->phase < PANIO_SSD1680_SETTLE) {
    panio_err_t status = panio_ssd1680_write(dev, op, ctx);
    return panio_i2c_retry(status, &op->phase, &op->retries, &op->err, ctx);
  }
  if (op->phase == PANIO_SSD1680_SETTLE) {
    op->phase = PANIO_SSD1680_BUSY;
    if (op->settle_ms != 0) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, op->settle_ms);
      return true;
    }
  }
  if (op->phase == PANIO_SSD1680_BUSY && panio_ssd1680_is_busy(dev, op, ctx)) return true;
  op->phase = PANIO_SSD1680_NEXT;
  return false;
}

/* phase COMMAND sends dev->command before the data, DATA continues with more of it. */
static void panio_ssd1680_load(panio_ssd1680_op_t *op, uint8_t phase, const uint8_t *data,
                               uint16_t len) {
  op->phase = phase;
  op->data = data;
  op->len = len;
  op->settle_ms = 0;
  op->polls = 0;
}

static void panio_ssd1680_send(panio_ssd1680_t *dev, panio_ssd1680_op_t *op, uint8_t command,
                               uint8_t len) {
  dev->command = command;
  panio_ssd1680_load(op, PANIO_SSD1680_COMMAND, dev->args, len);
}

/* The panel ignores what it gets while it is busy: each script starts here. */
static bool panio_ssd1680_await_idle(panio_ssd1680_op_t *op) {
  panio_ssd1680_load(op, PANIO_SSD1680_BUSY, NULL, 0);
  op->polls = PANIO_SSD1680_POLLS;
  return true;
}

static bool panio_ssd1680_fits(const panio_canvas_t *c) {
  return c->width > 0 && c->width <= 128 && c->height > 0 && c->height <= 296;
}

typedef bool (*panio_ssd1680_script_t)(panio_ssd1680_t *dev, panio_ssd1680_op_t *op);

/* script loads the transfer for op->step and returns false after the last one. */
static panio_poll_t panio_ssd1680_run(panio_ssd1680_t *dev, panio_ssd1680_op_t *op,
                                      const panio_ctx_t *ctx, panio_ssd1680_script_t script) {
  if (op->step == 0) {
    if (!panio_ssd1680_fits(&dev->canvas)) {
      op->result.ok = false;
      op->result.error = PANIO_SYM_invalid_region;
      return PANIO_POLL_READY;
    }
    if (dev->busy) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    dev->busy = true;
    op->phase = PANIO_SSD1680_NEXT;
  }
  while (!panio_ssd1680_advance(dev, op, ctx)) {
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

/* @snippet panio_ssd1680_send_and_wait */
/* BUSY rises some time after the command: the first look at it comes after a pause. */
static void panio_ssd1680_send_and_wait(panio_ssd1680_t *dev, panio_ssd1680_op_t *op,
                                        uint8_t command) {
  panio_ssd1680_send(dev, op, command, 0);
  op->settle_ms = PANIO_SSD1680_POLL_MS;
  op->polls = PANIO_SSD1680_POLLS;
}

/* @snippet panio_ssd1680_init */
enum { PANIO_SSD1680_ARGS = 4 };

/* Command, number of arguments, arguments. The size of the canvas is patched in. */
static const uint8_t PANIO_SSD1680_INIT[][2 + PANIO_SSD1680_ARGS] PANIO_PROGMEM = {
    {0x01, 3},             /* gate lines - 1 */
    {0x11, 1, 0x03},       /* x and y count up, x first */
    {0x44, 2},             /* RAM x window in bytes */
    {0x45, 4},             /* RAM y window */
    {0x3C, 1, 0x05},       /* border */
    {0x21, 2, 0x00, 0x80}, /* the glass starts at source 8 */
    {0x18, 1, 0x80},       /* internal temperature sensor */
};

static void panio_ssd1680_configure_panel(panio_ssd1680_t *dev, panio_ssd1680_op_t *op,
                                          uint8_t index) {
  const uint8_t *row = PANIO_SSD1680_INIT[index];
  uint16_t last_row = (uint16_t)(dev->canvas.height - 1);
  uint8_t command = PANIO_READ_U8(&row[0]);
  for (uint8_t i = 0; i < PANIO_SSD1680_ARGS; i++) dev->args[i] = PANIO_READ_U8(&row[2 + i]);
  if (command == 0x44) dev->args[1] = (uint8_t)((dev->canvas.width - 1) >> 3);
  if (command == 0x01 || command == 0x45) {
    uint8_t at = command == 0x01 ? 0 : 2;
    dev->args[at] = (uint8_t)last_row;
    dev->args[at + 1] = (uint8_t)(last_row >> 8);
  }
  panio_ssd1680_send(dev, op, command, PANIO_READ_U8(&row[1]));
}

static bool panio_ssd1680_init_script(panio_ssd1680_t *dev, panio_ssd1680_op_t *op) {
  if (op->step < 2) {
    if (dev->rst == PANIO_PIN_NONE) return true;
    panio_hal_gpio_write(dev->rst, op->step == 1);
    panio_ssd1680_load(op, PANIO_SSD1680_SETTLE, NULL, 0);
    op->settle_ms = 10;
    return true;
  }
  if (op->step == 2) return panio_ssd1680_await_idle(op);
  if (op->step == 3) {
    panio_ssd1680_send_and_wait(dev, op, 0x12); /* software reset */
    return true;
  }
  uint8_t index = (uint8_t)(op->step - 4);
  if (index == sizeof PANIO_SSD1680_INIT / sizeof PANIO_SSD1680_INIT[0]) return false;
  panio_ssd1680_configure_panel(dev, op, index);
  return true;
}

static panio_poll_t panio_ssd1680_init(panio_ssd1680_t *dev, panio_ssd1680_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_ssd1680_run(dev, op, ctx, panio_ssd1680_init_script);
}

/* @snippet panio_ssd1680_flush */
/* Row row of a page of the canvas, from pixel x on: leftmost pixel in the top bit, 0 for ink. */
static uint8_t panio_ssd1680_cell(const panio_canvas_t *c, const uint8_t *page, int16_t x,
                                  uint8_t row) {
  uint8_t cell = 0xFF;
  for (uint8_t i = 0; i < 8 && x + i < c->width; i++) {
    if ((page[x + i] >> row) & 1) cell &= (uint8_t)~(0x80u >> i);
  }
  return cell;
}

/* Turns a page of the canvas into up to eight rows in dev->tx and returns their length. */
static uint16_t panio_ssd1680_page(const panio_ssd1680_t *dev, uint16_t index) {
  const panio_canvas_t *c = &dev->canvas;
  const uint8_t *page = &c->data[(size_t)index * (size_t)c->width];
  int16_t rows = (int16_t)(c->height - index * 8);
  uint16_t len = 0;
  for (uint8_t row = 0; row < 8 && row < rows; row++) {
    for (int16_t x = 0; x < c->width; x += 8) {
      dev->tx[len++] = panio_ssd1680_cell(c, page, x, row);
    }
  }
  return len;
}

static bool panio_ssd1680_flush_script(panio_ssd1680_t *dev, panio_ssd1680_op_t *op) {
  if (op->step == 0) return panio_ssd1680_await_idle(op);
  uint16_t pages = (uint16_t)((dev->canvas.height + 7) >> 3);
  uint16_t page = (uint16_t)(op->step - 4);
  dev->args[0] = 0;
  dev->args[1] = 0;
  if (op->step == 1) {
    panio_ssd1680_send(dev, op, 0x4E, 1); /* RAM x counter */
  } else if (op->step == 2) {
    panio_ssd1680_send(dev, op, 0x4F, 2); /* RAM y counter */
  } else if (op->step == 3) {
    panio_ssd1680_send(dev, op, 0x24, 0);
  } else if (page < pages) {
    panio_ssd1680_load(op, PANIO_SSD1680_DATA, dev->tx, panio_ssd1680_page(dev, page));
  } else if (page == pages) {
    dev->args[0] = 0xF7; /* full refresh, then power off */
    panio_ssd1680_send(dev, op, 0x22, 1);
  } else if (page == pages + 1) {
    panio_ssd1680_send_and_wait(dev, op, 0x20);
  } else {
    return false;
  }
  return true;
}

static panio_poll_t panio_ssd1680_flush(panio_ssd1680_t *dev, panio_ssd1680_op_t *op,
                                        const panio_ctx_t *ctx) {
  return panio_ssd1680_run(dev, op, ctx, panio_ssd1680_flush_script);
}

/* @snippet panio_ssd1680_sleep */
static bool panio_ssd1680_sleep_script(panio_ssd1680_t *dev, panio_ssd1680_op_t *op) {
  if (op->step == 0) return panio_ssd1680_await_idle(op);
  if (op->step > 1) return false;
  dev->args[0] = 0x01;
  panio_ssd1680_send(dev, op, 0x10, 1);
  return true;
}

static panio_poll_t panio_ssd1680_sleep(panio_ssd1680_t *dev, panio_ssd1680_op_t *op,
                                        const panio_ctx_t *ctx) {
  return panio_ssd1680_run(dev, op, ctx, panio_ssd1680_sleep_script);
}
