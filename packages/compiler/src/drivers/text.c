/* @snippet panio_text_t */
/* Formats into chars, which hold cap bytes including the NUL; anything past that is cut off. With
 * a cap of 0 chars stay untouched. cut_break tells whether a line break was cut off. */
typedef struct {
  char *chars;
  uint16_t cap;
  uint16_t len;
  bool cut;
  bool cut_break;
#ifdef PANIO_TEXT_LOGS
  bool logs; /* a message for the log, which goes on in the next line instead of being cut off */
#endif
} panio_text_t;

/* @snippet panio_text_begin */
static void panio_text_begin(panio_text_t *text, char *chars, uint16_t cap) {
  *text = (panio_text_t){.chars = chars, .cap = cap};
  if (cap > 0) chars[0] = '\0';
}

/* @snippet panio_text_extend */
#ifdef PANIO_TEXT_LOGS
static void panio_text_extend(panio_text_t *text) {
  panio_hal_uart_log(text->chars);
  text->len = 0;
}
#endif

/* @snippet panio_text_char */
static void panio_text_char(panio_text_t *text, char symbol) {
#ifdef PANIO_TEXT_LOGS
  /* The first byte of a character tells how many more there are, which stay in the same line. */
  uint16_t end = text->len + 2u;
  for (uint8_t bits = (uint8_t)symbol; bits >= 0xC0u; bits <<= 1) end++;
  if (text->logs && end > text->cap) panio_text_extend(text);
#endif
  if (text->len + 1u >= text->cap) {
    text->cut = true;
    if (symbol == '\r' || symbol == '\n') text->cut_break = true;
    return;
  }
  text->chars[text->len] = symbol;
  text->len += 1;
  text->chars[text->len] = '\0';
}

/* @snippet panio_text_log */
static void panio_text_log(const panio_text_t *text) { panio_hal_uart_log(text->chars); }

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

/* @snippet panio_text_i33 */
static void panio_text_i33(panio_text_t *text, int64_t value) {
  if (value < 0) panio_text_char(text, '-');
  panio_text_u32(text, value < 0 ? 0u - (uint32_t)value : (uint32_t)value);
}

/* @snippet panio_text_i64 */
/* Divides byte by byte: on AVR, a 64-bit division would add 600 bytes. */
static void panio_text_i64(panio_text_t *text, int64_t value) {
  uint64_t magnitude = value < 0 ? 0u - (uint64_t)value : (uint64_t)value;
  uint8_t bytes[8];
  memcpy(bytes, &magnitude, sizeof bytes);
  char digits[20];
  uint8_t count = 0;
  uint8_t size = sizeof bytes;
  do {
    uint16_t rest = 0;
    for (uint8_t i = size; i-- > 0;) {
      rest = (uint16_t)(rest << 8 | bytes[i]);
      bytes[i] = (uint8_t)(rest / 10);
      rest %= 10;
    }
    digits[count++] = (char)('0' + rest);
    while (size > 0 && bytes[size - 1] == 0) size--;
  } while (size > 0);
  if (value < 0) panio_text_char(text, '-');
  while (count > 0) panio_text_char(text, digits[--count]);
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

/* @snippet panio_text_equal */
/* Not strcmp: on AVR both strings are in flash. */
static bool panio_text_equal(const char *a, const char *b) {
  while (PANIO_READ_U8(a) != '\0' && PANIO_READ_U8(a) == PANIO_READ_U8(b)) {
    a++;
    b++;
  }
  return PANIO_READ_U8(a) == PANIO_READ_U8(b);
}

/* @snippet panio_text_length */
/* JavaScript counts UTF-16 units, of which UTF-8 needs four bytes for two. */
static uint16_t panio_text_length(const char *flash) {
  uint16_t length = 0;
  for (uint8_t byte; (byte = PANIO_READ_U8(flash)) != 0; flash++) {
    if ((byte & 0xC0u) != 0x80u) length += byte >= 0xF0u ? 2 : 1;
  }
  return length;
}

/* @snippet panio_text_bool */
static void panio_text_bool(panio_text_t *text, bool value) {
  panio_text_flash(text, value ? PANIO_STR("true") : PANIO_STR("false"));
}
