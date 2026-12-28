/* @snippet panio_utf8_width */
/* 0 for a byte that starts no valid character. */
static uint8_t panio_utf8_width(const uint8_t *bytes, uint16_t left) {
  uint8_t first = bytes[0];
  if (first < 0x80) return 1;
  if (first < 0xC2 || first > 0xF4) return 0;
  uint8_t width = 2 + (first >= 0xE0) + (first >= 0xF0);
  if (left < width) return 0;
  for (uint8_t i = 1; i < width; i++) {
    if ((bytes[i] & 0xC0) != 0x80) return 0;
  }
  uint8_t second = bytes[1];
  if ((first == 0xE0 && second < 0xA0) || (first == 0xED && second >= 0xA0)) return 0;
  if ((first == 0xF0 && second < 0x90) || (first == 0xF4 && second >= 0x90)) return 0;
  return width;
}

/* @snippet panio_utf8_repair */
/* Preserve valid UTF-8 and replace each malformed byte with U+FFFD. text has room for a NUL after
 * cap bytes. */
static bool panio_utf8_repair(char *text, uint16_t length, uint16_t cap) {
  uint8_t *bytes = (uint8_t *)text;
  for (uint16_t pos = 0; pos < length;) {
    uint8_t width = panio_utf8_width(bytes + pos, length - pos);
    if (width) {
      pos += width;
      continue;
    }
    if (length + 2u > cap) return false;
    memmove(bytes + pos + 3, bytes + pos + 1, length - pos - 1);
    bytes[pos++] = 0xEF;
    bytes[pos++] = 0xBF;
    bytes[pos++] = 0xBD;
    length += 2;
  }
  bytes[length] = 0;
  return true;
}
