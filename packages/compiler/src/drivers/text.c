/* @snippet panio_text_begin */
/* Formatted text lives on the stack; anything past its capacity is cut off. */
typedef struct {
  uint8_t len;
  char chars[64];
} panio_text_t;

static void panio_text_begin(panio_text_t *text) {
  text->len = 0;
  text->chars[0] = '\0';
}

/* @snippet panio_text_char */
static void panio_text_char(panio_text_t *text, char symbol) {
  if (text->len + 1u >= sizeof text->chars) return;
  text->chars[text->len] = symbol;
  text->len += 1;
  text->chars[text->len] = '\0';
}

/* @snippet panio_text_flash */
static void panio_text_flash(panio_text_t *text, const char *flash) {
  for (char symbol; (symbol = (char)PANIO_READ_U8(flash)) != '\0'; flash++) {
    panio_text_char(text, symbol);
  }
}

/* @snippet panio_text_u32 */
static void panio_text_u32(panio_text_t *text, uint32_t value) {
  char digits[10];
  uint8_t count = 0;
  do {
    digits[count++] = (char)('0' + value % 10);
    value /= 10;
  } while (value > 0);
  while (count > 0) panio_text_char(text, digits[--count]);
}

/* @snippet panio_text_i32 */
static void panio_text_i32(panio_text_t *text, int32_t value) {
  if (value < 0) panio_text_char(text, '-');
  panio_text_u32(text, value < 0 ? 0u - (uint32_t)value : (uint32_t)value);
}

/* @snippet panio_text_f32 */
static void panio_text_f32(panio_text_t *text, float value, uint8_t decimals, bool trim) {
  if (value != value) {
    panio_text_flash(text, PANIO_STR("NaN"));
    return;
  }
  if (value < 0.0f) panio_text_char(text, '-');
  float magnitude = value < 0.0f ? -value : value;
  if (magnitude >= 4294967040.0f) {
    panio_text_flash(text, PANIO_STR("Infinity"));
    return;
  }
  uint32_t scale = 1;
  for (uint8_t i = 0; i < decimals; i++) scale *= 10;
  uint32_t whole = (uint32_t)magnitude;
  uint32_t fraction = (uint32_t)((magnitude - (float)whole) * (float)scale + 0.5f);
  if (fraction >= scale) {
    whole += 1;
    fraction -= scale;
  }
  panio_text_u32(text, whole);
  if (decimals == 0 || (trim && fraction == 0)) return;
  panio_text_char(text, '.');
  while (scale > 1 && !(trim && fraction == 0)) {
    scale /= 10;
    panio_text_char(text, (char)('0' + fraction / scale));
    fraction %= scale;
  }
}

/* @snippet panio_text_bool */
static void panio_text_bool(panio_text_t *text, bool value) {
  panio_text_flash(text, value ? PANIO_STR("true") : PANIO_STR("false"));
}
