/* @snippet panio_canvas_plot */
/* mono1: page-major, LSB on top. rgb565: row-major, big-endian. The caller has clipped x and y. */
static void panio_canvas_plot(const panio_canvas_t *c, uint16_t x, uint16_t y, uint16_t color) {
#ifdef PANIO_CANVAS_MONO1
  if (c->mono1) {
    uint8_t *cell = &c->data[(size_t)(y >> 3) * (size_t)c->width + x];
    uint8_t bit = (uint8_t)(1u << (y & 7));
    *cell = (uint8_t)(color != 0 ? *cell | bit : *cell & ~bit);
    return;
  }
#endif
#ifdef PANIO_CANVAS_RGB565
  uint8_t *cell = &c->data[((size_t)y * (size_t)c->width + x) * 2];
  cell[0] = (uint8_t)(color >> 8);
  cell[1] = (uint8_t)color;
#endif
}

/* @snippet panio_canvas_i16 */
/* Coordinates saturate to i16, like in @0xp/panio/std. */
static int32_t panio_canvas_i16(int32_t value) {
  return value < INT16_MIN ? INT16_MIN : value > INT16_MAX ? INT16_MAX : value;
}

/* @snippet panio_canvas_contains */
static bool panio_canvas_contains(const panio_canvas_t *c, int32_t x, int32_t y) {
  return x >= 0 && y >= 0 && x < c->width && y < c->height;
}

/* @snippet panio_canvas_pixel */
static void panio_canvas_pixel(const panio_canvas_t *c, int32_t x, int32_t y, uint16_t color) {
  if (panio_canvas_contains(c, x, y)) panio_canvas_plot(c, (uint16_t)x, (uint16_t)y, color);
}

/* @snippet panio_canvas_get_pixel */
static uint16_t panio_canvas_get_pixel(const panio_canvas_t *c, int32_t x, int32_t y) {
  if (!panio_canvas_contains(c, x, y)) return 0;
#ifdef PANIO_CANVAS_MONO1
  if (c->mono1) return (c->data[(size_t)(y >> 3) * (size_t)c->width + (size_t)x] >> (y & 7)) & 1;
#endif
#ifdef PANIO_CANVAS_RGB565
  const uint8_t *cell = &c->data[((size_t)y * (size_t)c->width + (size_t)x) * 2];
  return (uint16_t)((uint16_t)cell[0] << 8 | cell[1]);
#else
  return 0;
#endif
}

/* @snippet panio_canvas_row */
/* Colors count pixels from x on, all of which are on the canvas. */
static void panio_canvas_row(const panio_canvas_t *c, uint16_t x, uint16_t y, uint16_t count,
                             uint16_t color) {
#ifdef PANIO_CANVAS_MONO1
  if (c->mono1) {
    uint8_t *cell = &c->data[(size_t)(y >> 3) * (size_t)c->width + x];
    uint8_t bit = (uint8_t)(1u << (y & 7));
    for (; count > 0; count--, cell++) *cell = (uint8_t)(color != 0 ? *cell | bit : *cell & ~bit);
    return;
  }
#endif
#ifdef PANIO_CANVAS_RGB565
  uint8_t *cell = &c->data[((size_t)y * (size_t)c->width + x) * 2];
  for (; count > 0; count--) {
    *cell++ = (uint8_t)(color >> 8);
    *cell++ = (uint8_t)color;
  }
#endif
}

/* @snippet panio_canvas_fill_rect */
static void panio_canvas_fill_rect(const panio_canvas_t *c, int32_t x, int32_t y, int32_t w,
                                   int32_t h, uint16_t color) {
  int32_t left = panio_canvas_i16(x);
  int32_t top = panio_canvas_i16(y);
  int32_t right = left + panio_canvas_i16(w);
  int32_t bottom = top + panio_canvas_i16(h);
  if (left < 0) left = 0;
  if (top < 0) top = 0;
  if (right > c->width) right = c->width;
  if (bottom > c->height) bottom = c->height;
  if (right <= left) return;
  for (; top < bottom; top++) {
    panio_canvas_row(c, (uint16_t)left, (uint16_t)top, (uint16_t)(right - left), color);
  }
}

/* @snippet panio_canvas_clear */
static void panio_canvas_clear(const panio_canvas_t *c, uint16_t color) {
#ifdef PANIO_CANVAS_MONO1
  if (c->mono1) {
    memset(c->data, color == 0 ? 0 : 0xFF, (size_t)c->width * (size_t)((c->height + 7) >> 3));
    return;
  }
#endif
#ifdef PANIO_CANVAS_RGB565
  size_t bytes = (size_t)c->width * (size_t)c->height * 2;
  for (size_t i = 0; i < bytes; i += 2) {
    c->data[i] = (uint8_t)(color >> 8);
    c->data[i + 1] = (uint8_t)color;
  }
#endif
}

/* @snippet panio_canvas_line */
typedef struct {
  int32_t position;
  int32_t error;
  int32_t step;
  int32_t delta;
  int32_t span;
} panio_axis_t;

static int32_t panio_distance(int32_t a, int32_t b) { return a < b ? b - a : a - b; }

static panio_axis_t panio_axis(int32_t from, int32_t to, int32_t span) {
  int32_t step = to > from ? 1 : to < from ? -1 : 0;
  return (panio_axis_t){from, span >> 1, step, panio_distance(from, to), span};
}

static void panio_axis_advance(panio_axis_t *axis) {
  axis->error -= axis->delta;
  if (axis->error < 0) {
    axis->error += axis->span;
    axis->position += axis->step;
  }
}

static void panio_canvas_line(const panio_canvas_t *c, int32_t x0, int32_t y0, int32_t x1,
                              int32_t y1, uint16_t color) {
  int32_t from_x = panio_canvas_i16(x0);
  int32_t from_y = panio_canvas_i16(y0);
  int32_t to_x = panio_canvas_i16(x1);
  int32_t to_y = panio_canvas_i16(y1);
  int32_t across = panio_distance(from_x, to_x);
  int32_t down = panio_distance(from_y, to_y);
  int32_t span = across > down ? across : down;
  panio_axis_t horizontal = panio_axis(from_x, to_x, span);
  panio_axis_t vertical = panio_axis(from_y, to_y, span);
  for (int32_t step = 0; step <= span; step++) {
    panio_canvas_pixel(c, horizontal.position, vertical.position, color);
    panio_axis_advance(&horizontal);
    panio_axis_advance(&vertical);
  }
}

/* @snippet panio_canvas_rect */
static void panio_canvas_rect(const panio_canvas_t *c, int32_t x, int32_t y, int32_t w, int32_t h,
                              uint16_t color) {
  int32_t left = panio_canvas_i16(x);
  int32_t top = panio_canvas_i16(y);
  int32_t right = left + panio_canvas_i16(w) - 1;
  int32_t bottom = top + panio_canvas_i16(h) - 1;
  if (right < left || bottom < top) return;
  panio_canvas_fill_rect(c, left, top, w, 1, color);
  panio_canvas_fill_rect(c, left, bottom, w, 1, color);
  panio_canvas_fill_rect(c, left, top, 1, h, color);
  panio_canvas_fill_rect(c, right, top, 1, h, color);
}

/* @snippet panio_canvas_circle */
static void panio_canvas_octants(const panio_canvas_t *c, int32_t cx, int32_t cy, int32_t dx,
                                 int32_t dy, uint16_t color) {
  panio_canvas_pixel(c, cx + dx, cy + dy, color);
  panio_canvas_pixel(c, cx - dx, cy + dy, color);
  panio_canvas_pixel(c, cx + dx, cy - dy, color);
  panio_canvas_pixel(c, cx - dx, cy - dy, color);
  panio_canvas_pixel(c, cx + dy, cy + dx, color);
  panio_canvas_pixel(c, cx - dy, cy + dx, color);
  panio_canvas_pixel(c, cx + dy, cy - dx, color);
  panio_canvas_pixel(c, cx - dy, cy - dx, color);
}

static void panio_canvas_circle(const panio_canvas_t *c, int32_t cx, int32_t cy, int32_t r,
                                uint16_t color) {
  int32_t center_x = panio_canvas_i16(cx);
  int32_t center_y = panio_canvas_i16(cy);
  int32_t dx = panio_canvas_i16(r);
  int32_t dy = 0;
  int32_t error = 1 - dx;
  while (dx >= dy) {
    panio_canvas_octants(c, center_x, center_y, dx, dy, color);
    dy += 1;
    if (error >= 0) {
      dx -= 1;
      error -= 2 * dx;
    }
    error += 2 * dy + 1;
  }
}

/* @snippet FONT_5X7 */
/* One byte per column, LSB on top, for 0x20..0x7e. */
static const uint8_t FONT_5X7[475] PANIO_PROGMEM = {
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x5f, 0x00, 0x00, 0x00, 0x07, 0x00, 0x07, 0x00, 0x14,
    0x7f, 0x14, 0x7f, 0x14, 0x24, 0x2a, 0x7f, 0x2a, 0x12, 0x23, 0x13, 0x08, 0x64, 0x62, 0x36, 0x49,
    0x55, 0x22, 0x50, 0x00, 0x05, 0x03, 0x00, 0x00, 0x00, 0x1c, 0x22, 0x41, 0x00, 0x00, 0x41, 0x22,
    0x1c, 0x00, 0x14, 0x08, 0x3e, 0x08, 0x14, 0x08, 0x08, 0x3e, 0x08, 0x08, 0x00, 0x50, 0x30, 0x00,
    0x00, 0x08, 0x08, 0x08, 0x08, 0x08, 0x00, 0x60, 0x60, 0x00, 0x00, 0x20, 0x10, 0x08, 0x04, 0x02,
    0x3e, 0x51, 0x49, 0x45, 0x3e, 0x00, 0x42, 0x7f, 0x40, 0x00, 0x42, 0x61, 0x51, 0x49, 0x46, 0x21,
    0x41, 0x45, 0x4b, 0x31, 0x18, 0x14, 0x12, 0x7f, 0x10, 0x27, 0x45, 0x45, 0x45, 0x39, 0x3c, 0x4a,
    0x49, 0x49, 0x30, 0x01, 0x71, 0x09, 0x05, 0x03, 0x36, 0x49, 0x49, 0x49, 0x36, 0x06, 0x49, 0x49,
    0x29, 0x1e, 0x00, 0x36, 0x36, 0x00, 0x00, 0x00, 0x56, 0x36, 0x00, 0x00, 0x08, 0x14, 0x22, 0x41,
    0x00, 0x14, 0x14, 0x14, 0x14, 0x14, 0x00, 0x41, 0x22, 0x14, 0x08, 0x02, 0x01, 0x51, 0x09, 0x06,
    0x32, 0x49, 0x79, 0x41, 0x3e, 0x7e, 0x11, 0x11, 0x11, 0x7e, 0x7f, 0x49, 0x49, 0x49, 0x36, 0x3e,
    0x41, 0x41, 0x41, 0x22, 0x7f, 0x41, 0x41, 0x22, 0x1c, 0x7f, 0x49, 0x49, 0x49, 0x41, 0x7f, 0x09,
    0x09, 0x09, 0x01, 0x3e, 0x41, 0x49, 0x49, 0x7a, 0x7f, 0x08, 0x08, 0x08, 0x7f, 0x00, 0x41, 0x7f,
    0x41, 0x00, 0x20, 0x40, 0x41, 0x3f, 0x01, 0x7f, 0x08, 0x14, 0x22, 0x41, 0x7f, 0x40, 0x40, 0x40,
    0x40, 0x7f, 0x02, 0x0c, 0x02, 0x7f, 0x7f, 0x04, 0x08, 0x10, 0x7f, 0x3e, 0x41, 0x41, 0x41, 0x3e,
    0x7f, 0x09, 0x09, 0x09, 0x06, 0x3e, 0x41, 0x51, 0x21, 0x5e, 0x7f, 0x09, 0x19, 0x29, 0x46, 0x46,
    0x49, 0x49, 0x49, 0x31, 0x01, 0x01, 0x7f, 0x01, 0x01, 0x3f, 0x40, 0x40, 0x40, 0x3f, 0x1f, 0x20,
    0x40, 0x20, 0x1f, 0x3f, 0x40, 0x38, 0x40, 0x3f, 0x63, 0x14, 0x08, 0x14, 0x63, 0x07, 0x08, 0x70,
    0x08, 0x07, 0x61, 0x51, 0x49, 0x45, 0x43, 0x00, 0x7f, 0x41, 0x41, 0x00, 0x02, 0x04, 0x08, 0x10,
    0x20, 0x00, 0x41, 0x41, 0x7f, 0x00, 0x04, 0x02, 0x01, 0x02, 0x04, 0x40, 0x40, 0x40, 0x40, 0x40,
    0x00, 0x01, 0x02, 0x04, 0x00, 0x20, 0x54, 0x54, 0x54, 0x78, 0x7f, 0x48, 0x44, 0x44, 0x38, 0x38,
    0x44, 0x44, 0x44, 0x20, 0x38, 0x44, 0x44, 0x48, 0x7f, 0x38, 0x54, 0x54, 0x54, 0x18, 0x08, 0x7e,
    0x09, 0x01, 0x02, 0x0c, 0x52, 0x52, 0x52, 0x3e, 0x7f, 0x08, 0x04, 0x04, 0x78, 0x00, 0x44, 0x7d,
    0x40, 0x00, 0x20, 0x40, 0x44, 0x3d, 0x00, 0x7f, 0x10, 0x28, 0x44, 0x00, 0x00, 0x41, 0x7f, 0x40,
    0x00, 0x7c, 0x04, 0x18, 0x04, 0x78, 0x7c, 0x08, 0x04, 0x04, 0x78, 0x38, 0x44, 0x44, 0x44, 0x38,
    0x7c, 0x14, 0x14, 0x14, 0x08, 0x08, 0x14, 0x14, 0x18, 0x7c, 0x7c, 0x08, 0x04, 0x04, 0x08, 0x48,
    0x54, 0x54, 0x54, 0x20, 0x04, 0x3f, 0x44, 0x40, 0x20, 0x3c, 0x40, 0x40, 0x20, 0x7c, 0x1c, 0x20,
    0x40, 0x20, 0x1c, 0x3c, 0x40, 0x30, 0x40, 0x3c, 0x44, 0x28, 0x10, 0x28, 0x44, 0x0c, 0x50, 0x50,
    0x50, 0x3c, 0x44, 0x64, 0x54, 0x4c, 0x44, 0x00, 0x08, 0x36, 0x41, 0x00, 0x00, 0x00, 0x7f, 0x00,
    0x00, 0x00, 0x41, 0x36, 0x08, 0x00, 0x10, 0x08, 0x08, 0x10, 0x08,
};

/* @snippet panio_canvas_glyph */
static void panio_canvas_glyph(const panio_canvas_t *c, int32_t x, int32_t y, uint8_t code,
                               uint16_t color) {
  if (code < 0x20 || code > 0x7E) code = '?';
  const uint8_t *columns = &FONT_5X7[(uint16_t)(code - 0x20) * 5u];
  for (uint8_t column = 0; column < 5; column++, x++) {
    int32_t row = y;
    for (uint8_t bits = PANIO_READ_U8(&columns[column]); bits != 0; bits >>= 1, row++) {
      if (bits & 1) panio_canvas_pixel(c, x, row, color);
    }
  }
}

/* @snippet panio_canvas_text */
/* The first byte of a character draws its glyph, the others of UTF-8 none. */
static void panio_canvas_text(const panio_canvas_t *c, int32_t x, int32_t y, const char *flash,
                              uint16_t color) {
  int32_t left = panio_canvas_i16(x);
  int32_t top = panio_canvas_i16(y);
  for (uint8_t byte; (byte = PANIO_READ_U8(flash)) != 0; flash++) {
    if ((byte & 0xC0u) == 0x80u) continue;
    panio_canvas_glyph(c, left, top, byte, color);
    left += 6;
  }
}

/* @snippet panio_canvas_text_ram */
static void panio_canvas_text_ram(const panio_canvas_t *c, int32_t x, int32_t y, const char *chars,
                                  uint16_t color) {
  int32_t left = panio_canvas_i16(x);
  int32_t top = panio_canvas_i16(y);
  for (uint8_t byte; (byte = (uint8_t)*chars) != 0; chars++) {
    if ((byte & 0xC0u) == 0x80u) continue;
    panio_canvas_glyph(c, left, top, byte, color);
    left += 6;
  }
}

/* @snippet panio_canvas_blit */
static void panio_canvas_blit(const panio_canvas_t *c, const panio_canvas_t *src, int32_t x,
                              int32_t y) {
  int32_t left = panio_canvas_i16(x);
  int32_t top = panio_canvas_i16(y);
  for (int32_t row = 0; row < src->height; row++) {
    for (int32_t column = 0; column < src->width; column++) {
      panio_canvas_pixel(c, left + column, top + row, panio_canvas_get_pixel(src, column, row));
    }
  }
}
