/* Strings that know where their characters are. */

/* @snippet panio_string_in_ram */
static inline bool panio_string_in_ram(uint8_t flags) {
  return (flags & (PANIO_STR_RAM | PANIO_STR_HEAP)) != 0;
}

/* @snippet panio_string_byte */
/* On AVR, the same address means something else in flash. */
static inline uint8_t panio_string_byte(uint8_t flags, const char *at) {
  return panio_string_in_ram(flags) ? (uint8_t)*at : PANIO_READ_U8(at);
}

/* @snippet panio_string_of_n */
/* JavaScript counts UTF-16 units over size bytes, preserving embedded NULs. */
static panio_string_t panio_string_of_n(const char *chars, uint16_t size, uint8_t flags) {
  uint16_t length = 0;
  for (uint16_t i = 0; i < size; i++) {
    uint8_t byte = panio_string_byte(flags, chars + i);
    if ((byte & 0xC0u) != 0x80u) length += byte >= 0xF0u ? 2 : 1;
  }
  return (panio_string_t){chars, length, flags};
}

/* @snippet panio_string_of */
/* JavaScript counts UTF-16 units, of which UTF-8 needs four bytes for two. */
static panio_string_t panio_string_of(const char *chars, uint8_t flags) {
  uint16_t length = 0;
  for (const char *at = chars; panio_string_byte(flags, at) != 0; at++) {
    uint8_t byte = panio_string_byte(flags, at);
    if ((byte & 0xC0u) != 0x80u) length += byte >= 0xF0u ? 2 : 1;
  }
  return (panio_string_t){chars, length, flags};
}

/* @snippet panio_string_ram */
/* Borrows what a device keeps; a result without a value has no characters. */
static panio_string_t panio_string_ram(const char *chars) {
  if (chars == NULL) return (panio_string_t){PANIO_STR(""), 0, 0};
  return panio_string_of(chars, PANIO_STR_RAM);
}

/* @snippet panio_string_bytes */
static uint16_t panio_string_bytes(panio_string_t string) {
  if (string.chars == NULL) return 0;
  uint16_t bytes = 0;
  uint16_t units = 0;
  for (;;) {
    uint8_t byte = panio_string_byte(string.flags, string.chars + bytes);
    if ((byte & 0xC0u) == 0x80u) {
      bytes += 1;
      continue;
    }
    if (units >= string.length) break;
    bytes += 1;
    units = (uint16_t)(units + (byte >= 0xF0u ? 2u : 1u));
  }
  return bytes;
}

/* @snippet panio_text_string */
static void panio_text_string(panio_text_t *text, panio_string_t string) {
  uint16_t len = panio_string_bytes(string);
  for (uint16_t i = 0; i < len; i++) {
    panio_text_char(text, (char)panio_string_byte(string.flags, string.chars + i));
  }
}

/* @snippet panio_string_log */
static void panio_string_log(panio_string_t string) {
  if (panio_string_in_ram(string.flags)) {
    panio_hal_uart_log(string.chars);
  } else {
    PANIO_LOG_FLASH(string.chars);
  }
}

/* @snippet panio_string_equal */
static bool panio_string_equal(panio_string_t a, panio_string_t b) {
  if (a.length != b.length) return false;
  uint16_t len = panio_string_bytes(a);
  if (len != panio_string_bytes(b)) return false;
  for (uint16_t i = 0; i < len; i++) {
    if (panio_string_byte(a.flags, a.chars + i) != panio_string_byte(b.flags, b.chars + i)) {
      return false;
    }
  }
  return true;
}

/* @snippet panio_view_string */
static panio_str_view_t panio_view_string(panio_string_t string) {
  if (string.chars == NULL || string.length == 0) {
    return (panio_str_view_t){PANIO_STR(""), 0, false};
  }
  return (panio_str_view_t){string.chars, panio_string_bytes(string),
                            panio_string_in_ram(string.flags)};
}
