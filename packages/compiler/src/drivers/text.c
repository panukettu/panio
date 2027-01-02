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

/* @snippet panio_text_flash_n */
static void panio_text_flash_n(panio_text_t *text, const char *flash, uint16_t len) {
  for (uint16_t i = 0; i < len; i++) {
    panio_text_char(text, (char)PANIO_READ_U8(flash + i));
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

/* @snippet panio_text_radix_u32 */
static void panio_text_radix_u32(panio_text_t *text, uint32_t value, uint8_t radix) {
  char digits[32];
  uint8_t count = 0;
  do {
    uint8_t digit = (uint8_t)(value % radix);
    digits[count++] = (char)(digit < 10 ? '0' + digit : 'a' + (digit - 10));
    value /= radix;
  } while (value > 0);
  while (count > 0) panio_text_char(text, digits[--count]);
}

/* @snippet panio_text_radix_i32 */
static void panio_text_radix_i32(panio_text_t *text, int32_t value, uint8_t radix) {
  if (value < 0) panio_text_char(text, '-');
  panio_text_radix_u32(text, value < 0 ? 0u - (uint32_t)value : (uint32_t)value, radix);
}

/* @snippet panio_text_radix_i33 */
static void panio_text_radix_i33(panio_text_t *text, int64_t value, uint8_t radix) {
  if (value < 0) panio_text_char(text, '-');
  panio_text_radix_u32(text, value < 0 ? 0u - (uint32_t)value : (uint32_t)value, radix);
}

/* @snippet panio_text_radix_i64 */
/* Divides byte by byte: on AVR, a 64-bit division would add 600 bytes. */
static void panio_text_radix_i64(panio_text_t *text, int64_t value, uint8_t radix) {
  uint64_t magnitude = value < 0 ? 0u - (uint64_t)value : (uint64_t)value;
  uint8_t bytes[8];
  memcpy(bytes, &magnitude, sizeof bytes);
  char digits[64];
  uint8_t count = 0;
  uint8_t size = sizeof bytes;
  do {
    uint16_t rest = 0;
    for (uint8_t i = size; i-- > 0;) {
      rest = (uint16_t)(rest << 8 | bytes[i]);
      bytes[i] = (uint8_t)(rest / radix);
      rest %= radix;
    }
    digits[count++] = (char)(rest < 10 ? '0' + rest : 'a' + (rest - 10));
    while (size > 0 && bytes[size - 1] == 0) size--;
  } while (size > 0);
  if (value < 0) panio_text_char(text, '-');
  while (count > 0) panio_text_char(text, digits[--count]);
}

/* @snippet panio_text_zeros */
static void panio_text_zeros(panio_text_t *text, uint8_t decimals) {
  if (decimals == 0) return;
  panio_text_char(text, '.');
  for (uint8_t i = 0; i < decimals; i++) panio_text_char(text, '0');
}

/* @snippet panio_text_u32_fixed */
static void panio_text_u32_fixed(panio_text_t *text, uint32_t value, uint8_t decimals) {
  panio_text_u32(text, value);
  panio_text_zeros(text, decimals);
}

/* @snippet panio_text_i32_fixed */
static void panio_text_i32_fixed(panio_text_t *text, int32_t value, uint8_t decimals) {
  panio_text_i32(text, value);
  panio_text_zeros(text, decimals);
}

/* @snippet panio_text_i33_fixed */
static void panio_text_i33_fixed(panio_text_t *text, int64_t value, uint8_t decimals) {
  panio_text_i33(text, value);
  panio_text_zeros(text, decimals);
}

/* @snippet panio_text_i64_fixed */
static void panio_text_i64_fixed(panio_text_t *text, int64_t value, uint8_t decimals) {
  panio_text_i64(text, value);
  panio_text_zeros(text, decimals);
}

/* @snippet panio_text_u128_pow2 */
/* Formats (sig << shift) as base-10 digits without 64-bit division. */
static void panio_text_u128_pow2(panio_text_t *text, uint32_t sig, uint8_t shift) {
  uint8_t bytes[16] = {0};
  uint8_t byte_off = (uint8_t)(shift >> 3);
  uint32_t shifted = sig << (shift & 7u);
  for (uint8_t i = 0; i < 4 && (uint8_t)(byte_off + i) < sizeof bytes; i++) {
    bytes[byte_off + i] = (uint8_t)(shifted >> (i * 8u));
  }
  char digits[40];
  uint8_t count = 0;
  uint8_t size = sizeof bytes;
  while (size > 1 && bytes[size - 1] == 0) size--;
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
  while (count > 0) panio_text_char(text, digits[--count]);
}

/* @snippet panio_text_f32 */
static void panio_text_f32(panio_text_t *text, float value, uint8_t decimals, bool trim) {
  uint32_t bits;
  memcpy(&bits, &value, sizeof bits);
  uint8_t exp = (uint8_t)((bits >> 23) & 0xFFu);
  uint32_t sig = bits & UINT32_C(0x7FFFFF);
  if (exp == 0xFFu) {
    if (sig != 0) {
      panio_text_flash(text, PANIO_STR("NaN"));
      return;
    }
    if (value < 0.0f) panio_text_char(text, '-');
    panio_text_flash(text, PANIO_STR("Infinity"));
    return;
  }
  bool negative = value < 0.0f;
  if (exp >= 150u) {
    if (negative) panio_text_char(text, '-');
    panio_text_u128_pow2(text, sig | UINT32_C(0x800000), (uint8_t)(exp - 150u));
    if (!trim) panio_text_zeros(text, decimals);
    return;
  }
  uint32_t scale = 1;
  for (uint8_t i = 0; i < decimals; i++) scale *= 10u;
  uint32_t whole = 0;
  uint32_t fraction = 0;
  if (exp > 0u) {
    uint32_t m = sig | UINT32_C(0x800000);
    uint8_t shift = (uint8_t)(150u - exp);
    if (shift < 24u) {
      whole = m >> shift;
      uint32_t rem = m & ((UINT32_C(1) << shift) - 1u);
      fraction = (uint32_t)(((uint64_t)rem * scale + (UINT64_C(1) << (shift - 1u))) >> shift);
    } else if (shift < 45u) {
      fraction = (uint32_t)(((uint64_t)m * scale + (UINT64_C(1) << (shift - 1u))) >> shift);
    }
    if (fraction >= scale) {
      whole += 1u;
      fraction -= scale;
    }
  }
  if (negative && !(trim && whole == 0u && fraction == 0u)) panio_text_char(text, '-');
  panio_text_u32(text, whole);
  if (decimals == 0u || (trim && fraction == 0u)) return;
  panio_text_char(text, '.');
  while (scale > 1u && !(trim && fraction == 0u)) {
    scale /= 10u;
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

/* @snippet panio_to_u16_f32 */
static uint16_t panio_to_u16_f32(float value) {
  if (!isfinite(value) || value == 0.0f) return 0;
  float mod = fmodf(truncf(value), 65536.0f);
  if (mod < 0.0f) mod += 65536.0f;
  return (uint16_t)mod;
}

/* @snippet panio_text_codepoint */
static void panio_text_codepoint(panio_text_t *text, uint32_t cp) {
  if (cp > UINT32_C(0x10FFFF) || (cp >= 0xD800u && cp <= 0xDFFFu)) cp = 0xFFFDu;
  if (cp < 0x80u) {
    panio_text_char(text, (char)cp);
  } else if (cp < 0x800u) {
    panio_text_char(text, (char)(0xC0u | (cp >> 6)));
    panio_text_char(text, (char)(0x80u | (cp & 0x3Fu)));
  } else if (cp < UINT32_C(0x10000)) {
    panio_text_char(text, (char)(0xE0u | (cp >> 12)));
    panio_text_char(text, (char)(0x80u | ((cp >> 6) & 0x3Fu)));
    panio_text_char(text, (char)(0x80u | (cp & 0x3Fu)));
  } else {
    panio_text_char(text, (char)(0xF0u | (cp >> 18)));
    panio_text_char(text, (char)(0x80u | ((cp >> 12) & 0x3Fu)));
    panio_text_char(text, (char)(0x80u | ((cp >> 6) & 0x3Fu)));
    panio_text_char(text, (char)(0x80u | (cp & 0x3Fu)));
  }
}

/* @snippet panio_text_codepoint_i64 */
static void panio_text_codepoint_i64(panio_text_t *text, int64_t cp) {
  panio_text_codepoint(text, cp < 0 || cp > INT64_C(0x10FFFF) ? 0xFFFDu : (uint32_t)cp);
}

/* @snippet panio_text_codepoint_f32 */
static void panio_text_codepoint_f32(panio_text_t *text, float value) {
  bool valid = isfinite(value) && value >= 0.0f && value <= 1114111.0f && truncf(value) == value;
  panio_text_codepoint(text, valid ? (uint32_t)value : 0xFFFDu);
}

/* @snippet panio_text_char_codes */
static void panio_text_char_codes(panio_text_t *text, const uint16_t *units, uint16_t count) {
  for (uint16_t i = 0; i < count; i++) {
    uint32_t cp = units[i];
    if (cp >= 0xD800u && cp <= 0xDBFFu && i + 1u < count && units[i + 1u] >= 0xDC00u &&
        units[i + 1u] <= 0xDFFFu) {
      cp = UINT32_C(0x10000) + (((cp - 0xD800u) << 10) | (units[++i] - 0xDC00u));
    }
    panio_text_codepoint(text, cp);
  }
}

/* @snippet panio_str_view_t */
typedef struct {
  const char *chars;
  uint16_t len;
  bool in_ram;
} panio_str_view_t;

/* @snippet panio_view_byte */
static inline uint8_t panio_view_byte(panio_str_view_t view, uint16_t at) {
  return view.in_ram ? (uint8_t)view.chars[at] : PANIO_READ_U8(view.chars + at);
}

/* @snippet panio_view_flash */
static panio_str_view_t panio_view_flash(const char *chars) {
  if (chars == NULL) return (panio_str_view_t){PANIO_STR(""), 0, false};
  uint16_t len = 0;
  while (PANIO_READ_U8(chars + len) != 0) len++;
  return (panio_str_view_t){chars, len, false};
}

/* @snippet panio_view_ram */
static panio_str_view_t panio_view_ram(const char *chars) {
  if (chars == NULL) return (panio_str_view_t){PANIO_STR(""), 0, false};
  return (panio_str_view_t){chars, (uint16_t)strlen(chars), true};
}

/* @snippet panio_view_offset */
/* Maps a UTF-16 unit index to a UTF-8 byte offset; sets *split inside a surrogate pair. */
static uint16_t panio_view_offset(panio_str_view_t view, int32_t pos, bool *split) {
  if (split != NULL) *split = false;
  if (pos <= 0) return 0;
  if ((uint32_t)pos >= UINT32_C(0x20000)) return view.len;
  uint32_t target = (uint32_t)pos;
  uint32_t units = 0;
  uint16_t at = 0;
  while (at < view.len && units < target) {
    uint8_t byte = panio_view_byte(view, at++);
    while (at < view.len && (panio_view_byte(view, at) & 0xC0u) == 0x80u) at++;
    units += byte >= 0xF0u ? 2u : 1u;
  }
  if (split != NULL) *split = units > target;
  return at;
}

/* @snippet panio_view_matches */
static bool panio_view_matches(panio_str_view_t haystack, uint16_t at, panio_str_view_t needle) {
  if (needle.len > haystack.len || at > haystack.len - needle.len) return false;
  for (uint16_t i = 0; i < needle.len; i++) {
    if (panio_view_byte(haystack, (uint16_t)(at + i)) != panio_view_byte(needle, i)) return false;
  }
  return true;
}

/* @snippet panio_str_starts_with */
static bool panio_str_starts_with(panio_str_view_t haystack, panio_str_view_t needle, int32_t pos) {
  if (needle.len == 0) return true;
  bool split = false;
  uint16_t at = panio_view_offset(haystack, pos, &split);
  return !split && panio_view_matches(haystack, at, needle);
}

/* @snippet panio_str_ends_with */
static bool panio_str_ends_with(panio_str_view_t haystack, panio_str_view_t needle, int32_t end) {
  if (needle.len == 0) return true;
  bool split = false;
  uint16_t at = panio_view_offset(haystack, end, &split);
  if (split || at < needle.len) return false;
  return panio_view_matches(haystack, (uint16_t)(at - needle.len), needle);
}

/* @snippet panio_str_includes */
static bool panio_str_includes(panio_str_view_t haystack, panio_str_view_t needle, int32_t pos) {
  if (needle.len == 0) return true;
  uint16_t at = panio_view_offset(haystack, pos, NULL);
  if (needle.len > haystack.len) return false;
  uint16_t last = (uint16_t)(haystack.len - needle.len);
  for (; at <= last; at++) {
    if (panio_view_matches(haystack, at, needle)) return true;
  }
  return false;
}

/* @snippet panio_view_length */
static uint16_t panio_view_length(panio_str_view_t view) {
  uint16_t length = 0;
  for (uint16_t i = 0; i < view.len; i++) {
    uint8_t byte = panio_view_byte(view, i);
    if ((byte & 0xC0u) != 0x80u) length += byte >= 0xF0u ? 2 : 1;
  }
  return length;
}

/* @snippet panio_view_decode */
static uint32_t panio_view_decode(panio_str_view_t view, uint16_t *at) {
  uint8_t b0 = panio_view_byte(view, (*at)++);
  if (b0 < 0x80u) return b0;
  uint32_t cp;
  uint8_t more;
  if ((b0 & 0xE0u) == 0xC0u) {
    cp = b0 & 0x1Fu;
    more = 1;
  } else if ((b0 & 0xF0u) == 0xE0u) {
    cp = b0 & 0x0Fu;
    more = 2;
  } else {
    cp = b0 & 0x07u;
    more = 3;
  }
  while (more-- > 0 && *at < view.len) {
    uint8_t next = panio_view_byte(view, *at);
    if ((next & 0xC0u) != 0x80u) break;
    cp = (cp << 6) | (next & 0x3Fu);
    (*at)++;
  }
  return cp;
}

/* @snippet panio_utf16_iter_t */
typedef struct {
  panio_str_view_t view;
  uint16_t at;
  uint16_t low;
} panio_utf16_iter_t;

/* @snippet panio_utf16_next */
static bool panio_utf16_next(panio_utf16_iter_t *it, uint16_t *unit) {
  if (it->low != 0) {
    *unit = it->low;
    it->low = 0;
    return true;
  }
  if (it->at >= it->view.len) return false;
  uint32_t cp = panio_view_decode(it->view, &it->at);
  if (cp >= UINT32_C(0x10000)) {
    cp -= UINT32_C(0x10000);
    *unit = (uint16_t)(UINT32_C(0xD800) + (cp >> 10));
    it->low = (uint16_t)(UINT32_C(0xDC00) + (cp & 0x3FFu));
  } else {
    *unit = (uint16_t)cp;
  }
  return true;
}

/* @snippet panio_str_compare */
/* Compares UTF-8 views in JavaScript UTF-16 code unit order. */
static int8_t panio_str_compare(panio_str_view_t a, panio_str_view_t b) {
  panio_utf16_iter_t ia = {a, 0, 0};
  panio_utf16_iter_t ib = {b, 0, 0};
  for (;;) {
    uint16_t ua = 0;
    uint16_t ub = 0;
    bool ha = panio_utf16_next(&ia, &ua);
    bool hb = panio_utf16_next(&ib, &ub);
    if (!ha || !hb) return (int8_t)(ha - hb);
    if (ua != ub) return ua < ub ? -1 : 1;
  }
}

/* @snippet panio_pos_end_f32 */
/* For String.prototype.lastIndexOf, NaN searches from the end. */
static int32_t panio_pos_end_f32(float value) {
  return value != value ? INT32_MAX : panio_trunc_i32(value);
}

/* @snippet panio_str_index_of */
static int32_t panio_str_index_of(panio_str_view_t haystack, panio_str_view_t needle, int32_t pos) {
  if (needle.len == 0) {
    if (pos <= 0) return 0;
    uint16_t total = panio_view_length(haystack);
    return (uint32_t)pos >= total ? (int32_t)total : pos;
  }
  if (needle.len > haystack.len) return -1;
  uint32_t start = pos <= 0 ? 0u : (uint32_t)pos;
  uint16_t last = (uint16_t)(haystack.len - needle.len);
  uint32_t units = 0;
  uint16_t at = 0;
  while (at <= last) {
    if (units >= start && panio_view_matches(haystack, at, needle)) return (int32_t)units;
    uint8_t byte = panio_view_byte(haystack, at++);
    while (at < haystack.len && (panio_view_byte(haystack, at) & 0xC0u) == 0x80u) at++;
    units += byte >= 0xF0u ? 2u : 1u;
  }
  return -1;
}

/* @snippet panio_str_last_index_of */
static int32_t panio_str_last_index_of(panio_str_view_t haystack, panio_str_view_t needle,
                                       int32_t pos) {
  if (needle.len == 0) {
    if (pos <= 0) return 0;
    uint16_t total = panio_view_length(haystack);
    return (uint32_t)pos >= total ? (int32_t)total : pos;
  }
  if (needle.len > haystack.len) return -1;
  uint32_t limit = pos <= 0 ? 0u : (uint32_t)pos;
  uint16_t last = (uint16_t)(haystack.len - needle.len);
  int32_t found = -1;
  uint32_t units = 0;
  uint16_t at = 0;
  while (at <= last && units <= limit) {
    if (panio_view_matches(haystack, at, needle)) found = (int32_t)units;
    uint8_t byte = panio_view_byte(haystack, at++);
    while (at < haystack.len && (panio_view_byte(haystack, at) & 0xC0u) == 0x80u) at++;
    units += byte >= 0xF0u ? 2u : 1u;
  }
  return found;
}

/* @snippet panio_str_char_code_at */
static float panio_str_char_code_at(panio_str_view_t view, int32_t index) {
  if (index < 0 || (uint32_t)index >= UINT32_C(0x10000)) return NAN;
  uint16_t target = (uint16_t)index;
  panio_utf16_iter_t it = {view, 0, 0};
  uint16_t unit = 0;
  for (uint16_t i = 0; panio_utf16_next(&it, &unit); i++) {
    if (i == target) return (float)unit;
  }
  return NAN;
}

/* @snippet panio_str_code_point_at */
static bool panio_str_code_point_at(panio_str_view_t view, int32_t index, uint32_t *out) {
  if (index < 0 || (uint32_t)index >= UINT32_C(0x10000)) return false;
  uint16_t target = (uint16_t)index;
  uint16_t at = 0;
  uint16_t units = 0;
  while (at < view.len) {
    uint32_t cp = panio_view_decode(view, &at);
    if (units == target) {
      *out = cp;
      return true;
    }
    if (cp >= UINT32_C(0x10000)) {
      if ((uint16_t)(units + 1u) == target) {
        *out = UINT32_C(0xDC00) + ((cp - UINT32_C(0x10000)) & 0x3FFu);
        return true;
      }
      units += 2u;
    } else {
      units += 1u;
    }
  }
  return false;
}
