/* @snippet panio_ssd1306_send */
/* Starts one transfer of dev->tx. Returns false when the bus refused it and nothing is in flight. */
static bool panio_ssd1306_send(panio_ssd1306_t *dev, panio_ssd1306_op_t *op, const panio_ctx_t *ctx,
                               uint16_t len) {
  op->step += 1;
  panio_err_t err =
      panio_hal_i2c_write_async(dev->bus, dev->address, dev->tx, len, ctx->task_id, &op->err);
  if (err != PANIO_OK) op->err = err;
  return err == PANIO_OK;
}

static panio_poll_t panio_ssd1306_finish(panio_ssd1306_op_t *op) {
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_ssd1306_init */
static const uint8_t PANIO_SSD1306_INIT[] PANIO_PROGMEM = {
    0x00,       /* command stream */
    0xAE,       /* display off */
    0xD5, 0x80, /* clock divider */
    0xA8, 0x3F, /* multiplex ratio, patched to height - 1 */
    0xD3, 0x00, /* vertical offset */
    0x40,       /* start line 0 */
    0x8D, 0x14, /* charge pump on */
    0x20, 0x00, /* horizontal addressing */
    0xA1,       /* column 0 at the left */
    0xC8,       /* row 0 at the top */
    0xDA, 0x12, /* COM pin layout, patched for wide panels */
    0x81, 0xCF, /* contrast */
    0xD9, 0xF1, /* pre-charge period */
    0xDB, 0x40, /* VCOMH level */
    0xA4,       /* show RAM */
    0xA6,       /* not inverted */
    0x2E,       /* scrolling off */
    0xAF,       /* display on */
};
_Static_assert(sizeof PANIO_SSD1306_INIT <= PANIO_SSD1306_MIN_TX, "init must fit the tx buffer");

static panio_poll_t panio_ssd1306_init(panio_ssd1306_t *dev, panio_ssd1306_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (op->step > 0) return panio_ssd1306_finish(op);
  for (uint8_t i = 0; i < sizeof PANIO_SSD1306_INIT; i++) {
    dev->tx[i] = PANIO_READ_U8(&PANIO_SSD1306_INIT[i]);
  }
  dev->tx[5] = (uint8_t)(dev->canvas.height - 1);
  if (dev->canvas.width > 2 * dev->canvas.height) dev->tx[16] = 0x02;
  uint8_t len = sizeof PANIO_SSD1306_INIT;
  if (dev->canvas.width == 72 && dev->canvas.height == 40) {
    /* The 0.42" glass has no IREF resistor. Its tx buffer holds a row, so the longer init fits. */
    dev->tx[len - 1] = 0xAD;
    dev->tx[len++] = 0x30;
    dev->tx[len++] = 0xAF;
  }
  bool sent = panio_ssd1306_send(dev, op, ctx, len);
  return sent ? PANIO_POLL_PENDING : panio_ssd1306_finish(op);
}

/* @snippet panio_ssd1306_flush */
/* Panels narrower than the controller are wired to its center columns. */
static uint16_t panio_ssd1306_window(panio_ssd1306_t *dev, uint8_t pages) {
  uint8_t first = (uint8_t)((128 - dev->canvas.width) >> 1);
  uint8_t last = (uint8_t)(first + dev->canvas.width - 1);
  const uint8_t window[] = {0x00, 0x21, first, last, 0x22, 0, (uint8_t)(pages - 1)};
  memcpy(dev->tx, window, sizeof window);
  return sizeof window;
}

static uint16_t panio_ssd1306_page(panio_ssd1306_t *dev, uint8_t page) {
  size_t width = (size_t)dev->canvas.width;
  dev->tx[0] = 0x40;
  memcpy(&dev->tx[1], &dev->canvas.data[page * width], width);
  return (uint16_t)(width + 1);
}

static panio_poll_t panio_ssd1306_flush(panio_ssd1306_t *dev, panio_ssd1306_op_t *op,
                                        const panio_ctx_t *ctx) {
  uint8_t pages = (uint8_t)((dev->canvas.height + 7) >> 3);
  if (op->step > pages || op->err != PANIO_OK) return panio_ssd1306_finish(op);
  uint16_t len = op->step == 0 ? panio_ssd1306_window(dev, pages)
                               : panio_ssd1306_page(dev, (uint8_t)(op->step - 1));
  return panio_ssd1306_send(dev, op, ctx, len) ? PANIO_POLL_PENDING : panio_ssd1306_finish(op);
}

/* @snippet panio_ssd1306_set_contrast */
static panio_poll_t panio_ssd1306_set_contrast(panio_ssd1306_t *dev, panio_ssd1306_op_t *op,
                                               const panio_ctx_t *ctx) {
  if (op->step > 0) return panio_ssd1306_finish(op);
  dev->tx[0] = 0x00;
  dev->tx[1] = 0x81;
  dev->tx[2] = op->value;
  return panio_ssd1306_send(dev, op, ctx, 3) ? PANIO_POLL_PENDING : panio_ssd1306_finish(op);
}

/* @snippet panio_ssd1306_set_display_on */
static panio_poll_t panio_ssd1306_set_display_on(panio_ssd1306_t *dev, panio_ssd1306_op_t *op,
                                                 const panio_ctx_t *ctx) {
  if (op->step > 0) return panio_ssd1306_finish(op);
  dev->tx[0] = 0x00;
  dev->tx[1] = op->on ? 0xAF : 0xAE;
  return panio_ssd1306_send(dev, op, ctx, 2) ? PANIO_POLL_PENDING : panio_ssd1306_finish(op);
}
