/* @snippet panio_st7789_set_backlight */
static void panio_st7789_set_backlight(panio_st7789_t *dev, bool on) {
  if (dev->bl != PANIO_PIN_NONE) panio_hal_gpio_write(dev->bl, on);
}

/* @snippet panio_st7789_attach */
static panio_err_t panio_st7789_configure(const panio_st7789_t *dev) {
  return panio_hal_spi_configure(dev->bus, dev->mosi, PANIO_PIN_NONE, dev->sck, dev->cs,
                                 dev->freq_hz, dev->mode);
}

static void panio_st7789_attach(panio_st7789_t *dev) {
  const uint8_t outputs[] = {dev->dc, dev->rst, dev->bl};
  panio_st7789_configure(dev);
  for (uint8_t i = 0; i < sizeof outputs; i++) {
    if (outputs[i] == PANIO_PIN_NONE) continue;
    panio_hal_gpio_configure(outputs[i], PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  }
  panio_st7789_set_backlight(dev, false);
}

/* @snippet panio_st7789_run */
enum { PANIO_ST7789_COMMAND = 0, PANIO_ST7789_DATA, PANIO_ST7789_SETTLE, PANIO_ST7789_NEXT };

static uint8_t panio_spi_error(panio_err_t err) {
  return err == PANIO_ERR_OVERRUN ? PANIO_SYM_overrun : PANIO_SYM_timeout;
}

/* dc low selects the command register, dc high its data. */
static panio_err_t panio_st7789_write(panio_st7789_t *dev, panio_st7789_op_t *op,
                                      const panio_ctx_t *ctx, bool is_data) {
#ifdef PANIO_ST7789_SHARED_BUS
  panio_err_t configured = panio_st7789_configure(dev);
  if (configured != PANIO_OK) return configured;
#endif
  panio_hal_gpio_write(dev->dc, is_data);
  const uint8_t *tx = is_data ? op->data : &dev->command;
  return panio_hal_spi_write_async(dev->bus, tx, is_data ? op->len : 1, ctx->task_id, &op->err);
}

/* Advances the loaded command. Returns true while the task has to wait. */
static bool panio_st7789_advance(panio_st7789_t *dev, panio_st7789_op_t *op,
                                 const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return false;
  if (op->phase == PANIO_ST7789_DATA && op->len == 0) op->phase = PANIO_ST7789_SETTLE;
  if (op->phase < PANIO_ST7789_SETTLE) {
    panio_err_t status = panio_st7789_write(dev, op, ctx, op->phase == PANIO_ST7789_DATA);
    return panio_i2c_retry(status, &op->phase, &op->retries, &op->err, ctx);
  }
  bool settles = op->phase == PANIO_ST7789_SETTLE && op->settle_ms != 0;
  op->phase = PANIO_ST7789_NEXT;
  if (settles) panio_rt_sleep_ms(ctx->rt, ctx->task_id, op->settle_ms);
  return settles;
}

static void panio_st7789_load(panio_st7789_t *dev, panio_st7789_op_t *op, uint8_t command,
                              const uint8_t *data, size_t len, uint8_t settle_ms) {
  dev->command = command;
  op->data = data;
  op->len = len;
  op->settle_ms = settle_ms;
  op->phase = PANIO_ST7789_COMMAND;
}

typedef bool (*panio_st7789_script_t)(panio_st7789_t *dev, panio_st7789_op_t *op);

/* script loads the command for op->step and returns false after the last one. */
static panio_poll_t panio_st7789_run(panio_st7789_t *dev, panio_st7789_op_t *op,
                                     const panio_ctx_t *ctx, panio_st7789_script_t script) {
  if (op->step == 0) {
    if (dev->busy) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    dev->busy = true;
    op->phase = PANIO_ST7789_NEXT;
  }
  while (!panio_st7789_advance(dev, op, ctx)) {
    if (op->err != PANIO_OK || !script(dev, op)) {
      dev->busy = false;
      op->result.ok = op->err == PANIO_OK;
      if (!op->result.ok) op->result.error = panio_spi_error(op->err);
      return PANIO_POLL_READY;
    }
    op->step += 1;
  }
  return PANIO_POLL_PENDING;
}

/* @snippet panio_st7789_init */
typedef struct {
  uint8_t command;
  uint8_t data; /* 0xFF: none */
  uint8_t settle_ms;
} panio_st7789_command_t;

static const panio_st7789_command_t PANIO_ST7789_INIT[] PANIO_PROGMEM = {
    {0x01, 0xFF, 150}, /* software reset */
    {0x11, 0xFF, 10},  /* sleep out */
    {0x3A, 0x55, 0},   /* 16-bit color */
    {0x36, 0x00, 0},   /* RGB, top-left origin */
    {0x21, 0xFF, 0},   /* IPS panels are inverted */
    {0x13, 0xFF, 0},   /* normal display mode */
    {0x29, 0xFF, 10},  /* display on */
};

static void panio_st7789_reset(panio_st7789_t *dev, panio_st7789_op_t *op, bool level) {
  op->phase = PANIO_ST7789_NEXT;
  if (dev->rst == PANIO_PIN_NONE) return;
  panio_hal_gpio_write(dev->rst, level);
  op->settle_ms = level ? 120 : 10;
  op->phase = PANIO_ST7789_SETTLE;
}

static bool panio_st7789_init_script(panio_st7789_t *dev, panio_st7789_op_t *op) {
  if (op->step < 2) {
    panio_st7789_reset(dev, op, op->step == 1);
    return true;
  }
  uint8_t index = (uint8_t)(op->step - 2);
  if (index == sizeof PANIO_ST7789_INIT / sizeof PANIO_ST7789_INIT[0]) {
    panio_st7789_set_backlight(dev, true);
    return false;
  }
  const panio_st7789_command_t *entry = &PANIO_ST7789_INIT[index];
  dev->args[0] = PANIO_READ_U8(&entry->data);
  panio_st7789_load(dev, op, PANIO_READ_U8(&entry->command), dev->args, dev->args[0] != 0xFF,
                    PANIO_READ_U8(&entry->settle_ms));
  return true;
}

static panio_poll_t panio_st7789_init(panio_st7789_t *dev, panio_st7789_op_t *op,
                                      const panio_ctx_t *ctx) {
  return panio_st7789_run(dev, op, ctx, panio_st7789_init_script);
}

/* @snippet panio_st7789_flush */
/* The others retry once per tick, which a wait of 1 ms can end on too. */
#ifdef PANIO_ST7789_SHARED_BUS
enum { PANIO_ST7789_TURN_MS = 2 };
#else
enum { PANIO_ST7789_TURN_MS = 0 };
#endif

static void panio_st7789_range(panio_st7789_t *dev, panio_st7789_op_t *op, uint8_t command,
                               uint16_t first, int16_t size) {
  uint16_t last = (uint16_t)(first + size - 1);
  dev->args[0] = (uint8_t)(first >> 8);
  dev->args[1] = (uint8_t)first;
  dev->args[2] = (uint8_t)(last >> 8);
  dev->args[3] = (uint8_t)last;
  panio_st7789_load(dev, op, command, dev->args, 4, 0);
}

static bool panio_st7789_flush_script(panio_st7789_t *dev, panio_st7789_op_t *op) {
  const panio_canvas_t *c = &dev->canvas;
  if (op->step == 0) {
    panio_st7789_range(dev, op, 0x2A, dev->x_offset, c->width);
  } else if (op->step == 1) {
    panio_st7789_range(dev, op, 0x2B, dev->y_offset, c->height);
  } else if (op->step == 2) {
    panio_st7789_load(dev, op, 0x2C, c->data, (size_t)c->width * (size_t)c->height * 2,
                      PANIO_ST7789_TURN_MS);
  }
  return op->step < 3;
}

static panio_poll_t panio_st7789_flush(panio_st7789_t *dev, panio_st7789_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_st7789_run(dev, op, ctx, panio_st7789_flush_script);
}
