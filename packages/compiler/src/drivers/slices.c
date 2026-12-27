/* Strings that know their length instead of ending with a NUL, such as those of a request. */

/* @snippet panio_slice_of */
static panio_http_slice_t panio_slice_of(const char *chars) {
  if (chars == NULL) chars = "";
  return (panio_http_slice_t){chars, (uint16_t)strlen(chars)};
}

/* @snippet panio_slice_equal */
static bool panio_slice_equal(panio_http_slice_t a, panio_http_slice_t b) {
  return a.len == b.len && (a.len == 0 || memcmp(a.ptr, b.ptr, a.len) == 0);
}

/* @snippet panio_slice_length */
/* JavaScript counts UTF-16 units, of which UTF-8 needs four bytes for two. */
static uint16_t panio_slice_length(panio_http_slice_t slice) {
  uint16_t length = 0;
  for (uint16_t i = 0; i < slice.len; i++) {
    uint8_t byte = (uint8_t)slice.ptr[i];
    if ((byte & 0xC0u) != 0x80u) length += byte >= 0xF0u ? 2 : 1;
  }
  return length;
}

/* @snippet panio_text_slice */
static void panio_text_slice(panio_text_t *text, panio_http_slice_t slice) {
  for (uint16_t i = 0; i < slice.len; i++) panio_text_char(text, slice.ptr[i]);
}

/* @snippet panio_slice_log */
static void panio_slice_log(panio_http_slice_t slice) {
  if (slice.len == 0) panio_hal_uart_log("");
  char chars[64];
  for (uint16_t at = 0; at < slice.len;) {
    uint16_t rest = (uint16_t)(slice.len - at);
    uint16_t size = rest < sizeof chars ? rest : (uint16_t)(sizeof chars - 1);
    memcpy(chars, slice.ptr + at, size);
    chars[size] = '\0';
    panio_hal_uart_log(chars);
    at = (uint16_t)(at + size);
  }
}
