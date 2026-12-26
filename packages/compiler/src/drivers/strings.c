/* Replaces two helpers of text.c, and adds more, in programs that build strings and keep them. */

/* @snippet panio_text_t */
/* Formats into chars, which hold cap bytes including the NUL. Without a place in the source for
 * running out of memory, anything past that is cut off; with one, chars are on the heap and grow. */
typedef struct {
  char *chars;
  const char *file;
  uint16_t line;
  uint16_t cap;
  uint16_t len;
  bool cut;
} panio_text_t;

/* @snippet panio_text_begin */
static void panio_text_begin(panio_text_t *text, char *chars, uint16_t cap) {
  *text = (panio_text_t){.chars = chars, .cap = cap};
  if (cap > 0) chars[0] = '\0';
}

/* @snippet panio_text_char */
static void panio_text_char(panio_text_t *text, char symbol) {
  if (text->len + 1u >= text->cap) {
    if (text->file == NULL) {
      text->cut = true;
      return;
    }
    text->chars = panio_heap_grow_array(text->chars, &text->cap, (uint16_t)(text->len + 2u), 1,
                                        text->file, text->line);
  }
  text->chars[text->len] = symbol;
  text->len += 1;
  text->chars[text->len] = '\0';
}

/* @snippet panio_string_byte */
/* On AVR, the same address means something else in flash. */
static inline uint8_t panio_string_byte(uint8_t flags, const char *at) {
  return (flags & PANIO_STR_HEAP) != 0 ? (uint8_t)*at : PANIO_READ_U8(at);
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

/* @snippet panio_text_build */
static void panio_text_build(panio_text_t *text, const char *file, uint16_t line) {
  *text = (panio_text_t){.file = file, .line = line};
}

/* @snippet panio_text_finish */
static panio_string_t panio_text_finish(panio_text_t *text) {
  if (text->len == 0) return (panio_string_t){PANIO_STR(""), 0, 0};
  char *chars = panio_heap_realloc(text->chars, text->len + 1u, text->file, text->line);
  return panio_string_of(chars, PANIO_STR_HEAP);
}

/* @snippet panio_text_string */
static void panio_text_string(panio_text_t *text, panio_string_t string) {
  for (const char *at = string.chars; panio_string_byte(string.flags, at) != 0; at++) {
    panio_text_char(text, (char)panio_string_byte(string.flags, at));
  }
}

/* @snippet panio_string_copy */
/* Devices keep their strings in RAM that they use again. */
static panio_string_t panio_string_copy(const char *chars, const char *file, uint16_t line) {
  panio_text_t text;
  panio_text_build(&text, file, line);
  for (; chars != NULL && *chars != '\0'; chars++) panio_text_char(&text, *chars);
  return panio_text_finish(&text);
}

/* @snippet panio_string_log */
static void panio_string_log(panio_string_t string) {
  if ((string.flags & PANIO_STR_HEAP) != 0) {
    panio_hal_uart_log(string.chars);
  } else {
    PANIO_LOG_FLASH(string.chars);
  }
}

/* @snippet panio_string_equal */
static bool panio_string_equal(panio_string_t a, panio_string_t b) {
  if (a.length != b.length) return false;
  for (;; a.chars++, b.chars++) {
    uint8_t byte = panio_string_byte(a.flags, a.chars);
    if (byte != panio_string_byte(b.flags, b.chars)) return false;
    if (byte == 0) return true;
  }
}

/* @snippet panio_string_release */
static void panio_string_release(panio_string_t string) {
  if ((string.flags & PANIO_STR_HEAP) != 0) {
    (void)panio_heap_release((void *)(uintptr_t)string.chars);
  }
}

/* @snippet panio_string_retain */
static panio_string_t panio_string_retain(panio_string_t string, const char *file, uint16_t line) {
  if ((string.flags & PANIO_STR_HEAP) != 0) {
    panio_heap_retain((void *)(uintptr_t)string.chars, file, line);
  }
  return string;
}

/* @snippet panio_string_move */
/* Stores a string that the caller gives up. */
static void panio_string_move(panio_string_t *slot, panio_string_t next) {
  panio_string_t old = *slot;
  *slot = next;
  panio_string_release(old);
}

/* @snippet panio_string_drop */
static void panio_string_drop(panio_string_t *slot) {
  panio_string_move(slot, (panio_string_t){0});
}

/* @snippet panio_string_put */
static void panio_string_put(panio_string_t *slot, panio_string_t next, const char *file,
                             uint16_t line) {
  panio_string_move(slot, panio_string_retain(next, file, line));
}
