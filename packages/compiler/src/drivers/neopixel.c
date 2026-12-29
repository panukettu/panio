/* @snippet panio_neopixel_set_pixel */
static void panio_neopixel_set_pixel(panio_neopixel_t *strip, int32_t index, uint8_t r, uint8_t g,
                                     uint8_t b, uint8_t w) {
  if (index < 0 || index >= (int32_t)strip->count) return;
  uint8_t *pixel = &strip->pixels[(size_t)index * strip->channels];
  pixel[0] = r;
  pixel[1] = g;
  pixel[2] = b;
  if (strip->channels == 4) pixel[3] = w;
}

/* @snippet panio_neopixel_set_hsv */
static float panio_unit(float value) { return value < 0.0f ? 0.0f : value > 1.0f ? 1.0f : value; }

/* offset selects the channel: 5 is red, 3 is green, 1 is blue. */
static uint8_t panio_hsv_channel(float offset, float h, float s, float v) {
  float turn = (offset + h / 60.0f) / 6.0f;
  turn -= (float)(int32_t)turn;
  float sector = (turn < 0.0f ? turn + 1.0f : turn) * 6.0f;
  float chroma = sector < 4.0f - sector ? sector : 4.0f - sector;
  return (uint8_t)(255.0f * v * (1.0f - s * panio_unit(chroma)) + 0.5f);
}

static void panio_neopixel_set_hsv(panio_neopixel_t *strip, int32_t index, float h, float s,
                                   float v) {
  float saturation = panio_unit(s);
  float value = panio_unit(v);
  panio_neopixel_set_pixel(strip, index, panio_hsv_channel(5.0f, h, saturation, value),
                           panio_hsv_channel(3.0f, h, saturation, value),
                           panio_hsv_channel(1.0f, h, saturation, value), 0);
}

/* @snippet panio_neopixel_fill */
static void panio_neopixel_fill(panio_neopixel_t *strip, uint8_t r, uint8_t g, uint8_t b,
                                uint8_t w) {
  for (int32_t i = 0; i < (int32_t)strip->count; i++) panio_neopixel_set_pixel(strip, i, r, g, b, w);
}

/* @snippet panio_neopixel_clear */
static void panio_neopixel_clear(panio_neopixel_t *strip) {
  memset(strip->pixels, 0, (size_t)strip->count * strip->channels);
}

/* @snippet panio_neopixel_show */
/* The HAL sends one strip at a time, so the others wait for their turn. */
static panio_poll_t panio_neopixel_show(panio_neopixel_t *strip, panio_neopixel_op_t *op,
                                        const panio_ctx_t *ctx) {
  if (op->started) return PANIO_POLL_READY;
  uint16_t len = (uint16_t)(strip->count * strip->channels);
  panio_err_t err = panio_hal_neopixel_write_async(
      strip->pin, strip->pixels, len, (panio_neopixel_order_t)strip->order, ctx->task_id);
  if (err == PANIO_ERR_BUSY && op->retries < 100) {
    op->retries++;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  op->started = true;
  return err == PANIO_OK ? PANIO_POLL_PENDING : PANIO_POLL_READY;
}
