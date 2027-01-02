/* Replaces some helpers of text.c, and adds more, in programs that build strings and keep them. */

/* @snippet panio_text_t */
/* Formats into chars, which hold cap bytes including the NUL. Without a place in the source for
 * running out of memory, anything past that is cut off; with one, chars are on the heap and grow.
 * cut_break tells whether a line break was cut off. */
typedef struct {
  char *chars;
  const char *file;
  uint16_t line;
  uint16_t cap;
  uint16_t len;
  bool cut;
  bool cut_break;
#ifdef PANIO_TEXT_LOGS
  bool logs; /* a message for the log, which gets more room when it needs that */
  bool owned; /* chars of a message are on the heap */
#endif
} panio_text_t;

/* @snippet panio_text_begin */
static void panio_text_begin(panio_text_t *text, char *chars, uint16_t cap) {
  *text = (panio_text_t){.chars = chars, .cap = cap};
  if (cap > 0) chars[0] = '\0';
}

/* @snippet panio_text_extend */
#ifdef PANIO_TEXT_LOGS
/* A message that the heap has no room for goes on in the next line. Core 1 cannot use the heap. */
static void panio_text_extend(panio_text_t *text) {
  char *more = NULL;
#if PANIO_CORES > 1
  if (panio_hal_core_id() == 0)
#endif
    if (text->cap <= INT16_MAX) more = panio_heap_try_alloc(text->cap * 2u);
  if (more == NULL) {
    panio_hal_uart_log(text->chars);
    text->len = 0;
    return;
  }
  memcpy(more, text->chars, text->len);
  if (text->owned) panio_heap_free(text->chars);
  text->chars = more;
  text->cap *= 2;
  text->owned = true;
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
    if (text->file == NULL) {
      text->cut = true;
      if (symbol == '\r' || symbol == '\n') text->cut_break = true;
      return;
    }
    text->chars = panio_heap_grow_array(text->chars, &text->cap, (uint16_t)(text->len + 2u), 1,
                                        text->file, text->line);
  }
  text->chars[text->len] = symbol;
  text->len += 1;
  text->chars[text->len] = '\0';
}

/* @snippet panio_text_log */
static void panio_text_log(panio_text_t *text) {
  panio_hal_uart_log(text->chars);
  if (text->owned) panio_heap_free(text->chars);
}

/* @snippet panio_text_build */
static void panio_text_build(panio_text_t *text, const char *file, uint16_t line) {
  *text = (panio_text_t){.file = file, .line = line};
}

/* @snippet panio_text_finish */
static panio_string_t panio_text_finish(panio_text_t *text) {
  if (text->len == 0) {
    panio_heap_free(text->chars);
    return (panio_string_t){PANIO_STR(""), 0, 0};
  }
  char *chars = panio_heap_realloc(text->chars, text->len + 1u, text->file, text->line);
  return panio_string_of_n(chars, text->len, PANIO_STR_HEAP);
}

/* @snippet panio_text_resume */
/* Goes on with the string in the slot, and takes over its characters if nothing else holds them. */
static void panio_text_resume(panio_text_t *text, panio_string_t *slot, const char *file,
                              uint16_t line) {
  panio_text_build(text, file, line);
  char *chars = (char *)(uintptr_t)slot->chars;
  if ((slot->flags & PANIO_STR_HEAP) == 0 || panio_heap_rc(chars) != 1) {
    panio_text_string(text, *slot);
    return;
  }
  text->chars = chars;
  text->len = panio_string_bytes(*slot);
  text->cap = text->len + 1u;
  *slot = (panio_string_t){PANIO_STR(""), 0, 0};
}

/* @snippet panio_string_copy */
/* Devices keep their strings in RAM that they use again. */
static panio_string_t panio_string_copy(const char *chars, const char *file, uint16_t line) {
  panio_text_t text;
  panio_text_build(&text, file, line);
  for (; chars != NULL && *chars != '\0'; chars++) panio_text_char(&text, *chars);
  return panio_text_finish(&text);
}

/* @snippet panio_string_try_copy */
/* Copies size characters, none of which is a NUL, if the heap has room for them. */
static bool panio_string_try_copy(const char *chars, uint16_t size, panio_string_t *out) {
  if (size == 0) {
    *out = (panio_string_t){PANIO_STR(""), 0, 0};
    return true;
  }
  char *copy = panio_heap_try_alloc(size + 1u);
  if (copy == NULL) return false;
  memcpy(copy, chars, size);
  copy[size] = '\0';
  *out = panio_string_of_n(copy, size, PANIO_STR_HEAP);
  return true;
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

/* @snippet panio_slice_copy */
static panio_string_t panio_slice_copy(panio_http_slice_t slice, const char *file, uint16_t line) {
  panio_text_t text;
  panio_text_build(&text, file, line);
  panio_text_slice(&text, slice);
  return panio_text_finish(&text);
}
