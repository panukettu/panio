/* @snippet panio_hx711_init */
/* The pull-up keeps a missing chip "not ready". */
static void panio_hx711_init(const panio_hx711_t *dev) {
  panio_hal_gpio_configure(dev->dout, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  panio_hal_gpio_configure(dev->sck, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_write(dev->sck, false);
}

/* @snippet panio_hx711_sample */
enum { PANIO_HX711_POLL_MS = 5, PANIO_HX711_MAX_POLLS = 100 };

static void panio_hx711_hold(void) {
  uint32_t start = panio_hal_now_us();
  while (panio_hal_now_us() - start < 2) {
  }
}

/* sck high for 60 us powers the chip down, so no IRQ may stretch the pulse. The bit it shifts out
 * stays on dout until the next one. */
static bool panio_hx711_pulse(const panio_hx711_t *dev) {
  uint32_t irq = panio_hal_irq_save();
  panio_hal_gpio_write(dev->sck, true);
  panio_hx711_hold();
  panio_hal_gpio_write(dev->sck, false);
  panio_hal_irq_restore(irq);
  panio_hx711_hold();
  return panio_hal_gpio_read(dev->dout);
}

/* The pulses after the 24 data bits select input and gain of the next conversion. */
static int32_t panio_hx711_shift(const panio_hx711_t *dev) {
  uint32_t raw = 0;
  for (uint8_t i = 0; i < 24; i++) raw = (raw << 1) | panio_hx711_pulse(dev);
  for (uint8_t i = 0; i < dev->gain_pulses; i++) panio_hx711_pulse(dev);
  return (raw & 0x800000u) ? (int32_t)(raw | 0xFF000000u) : (int32_t)raw;
}

/* Returns true while the task has to wait. The chip powers up at gain 128, so the first conversion
 * for another gain is dropped. */
static bool panio_hx711_sample(panio_hx711_t *dev, panio_hx711_op_t *op, const panio_ctx_t *ctx) {
  if (!panio_hal_gpio_read(dev->dout)) {
    bool valid = dev->gain_set || dev->gain_pulses == 1;
    op->raw.value = panio_hx711_shift(dev);
    dev->gain_set = true;
    op->polls = 0;
    if (valid) return false;
  }
  if (op->polls == PANIO_HX711_MAX_POLLS) {
    dev->gain_set = false;
    op->err = PANIO_ERR_TIMEOUT;
    return false;
  }
  op->polls += 1;
  panio_rt_sleep_ms(ctx->rt, ctx->task_id, PANIO_HX711_POLL_MS);
  return true;
}

/* @snippet panio_hx711_read_raw */
static panio_poll_t panio_hx711_read_raw(panio_hx711_t *dev, panio_hx711_op_t *op,
                                         const panio_ctx_t *ctx) {
  if (panio_hx711_sample(dev, op, ctx)) return PANIO_POLL_PENDING;
  op->raw.ok = op->err == PANIO_OK;
  if (!op->raw.ok) op->raw.error = PANIO_SYM_timeout;
  return PANIO_POLL_READY;
}

/* @snippet panio_hx711_is_scale */
/* Finite and not 0. Upside-down load cells have negative scales. */
static bool panio_hx711_is_scale(float scale) { return scale != 0.0f && scale - scale == 0.0f; }

/* @snippet panio_hx711_read */
static panio_poll_t panio_hx711_read(panio_hx711_t *dev, panio_hx711_op_t *op,
                                     const panio_ctx_t *ctx) {
  if (panio_hx711_sample(dev, op, ctx)) return PANIO_POLL_PENDING;
  op->weight.ok = op->err == PANIO_OK;
  if (!op->weight.ok) {
    op->weight.error = PANIO_SYM_timeout;
  } else if (panio_hx711_is_scale(dev->scale)) {
    op->weight.value = ((float)op->raw.value - (float)dev->offset) / dev->scale;
  } else {
    op->weight.value = 0.0f;
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_hx711_tare */
/* The sum of 255 samples of 24 bits fits 32 bits. */
static panio_poll_t panio_hx711_tare(panio_hx711_t *dev, panio_hx711_op_t *op,
                                     const panio_ctx_t *ctx) {
  if (panio_hx711_sample(dev, op, ctx)) return PANIO_POLL_PENDING;
  if (op->err != PANIO_OK) {
    op->result.error = PANIO_SYM_timeout;
    return PANIO_POLL_READY;
  }
  op->sum += op->raw.value;
  op->taken += 1;
  if (op->taken < op->samples) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, PANIO_HX711_POLL_MS);
    return PANIO_POLL_PENDING;
  }
  dev->offset = op->sum / op->taken;
  op->result.ok = true;
  return PANIO_POLL_READY;
}

/* @snippet panio_hx711_set_scale */
static void panio_hx711_set_scale(panio_hx711_t *dev, float scale) {
  if (panio_hx711_is_scale(scale)) dev->scale = scale;
}

/* @snippet panio_hx711_set_offset */
static void panio_hx711_set_offset(panio_hx711_t *dev, int32_t offset) { dev->offset = offset; }
