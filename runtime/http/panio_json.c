#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
#include "panio_json.h"

#include <float.h>
#include <math.h>
#include <string.h>

#include "panio_http.h"

typedef panio_json_writer_t writer_t;
typedef panio_json_scanner_t scanner_t;

void panio_json_writer_init(writer_t *w, char *buf, uint16_t cap) {
  *w = (writer_t){.buf = buf, .cap = cap, .overflow = !cap};
  if (cap) buf[0] = '\0';
}

static void put(writer_t *w, char c) {
  if (w->overflow || w->len + 1u >= w->cap) {
    w->overflow = true;
    return;
  }
  w->buf[w->len++] = c;
  w->buf[w->len] = '\0';
}

static void append(writer_t *w, const char *text, size_t len) {
  if (w->overflow) return;
  size_t room = w->cap - w->len - 1u;
  if (len > room) {
    len = room;
    w->overflow = true;
  }
  memmove(w->buf + w->len, text, len);
  w->len += len;
  w->buf[w->len] = '\0';
}

static void prefix(writer_t *w) {
  if (w->len && !strchr("[{:", w->buf[w->len - 1])) put(w, ',');
}

static void literal(writer_t *w, const char *text) {
  prefix(w);
  while (*text) put(w, *text++);
}

void panio_json_write_array_begin(writer_t *w) { literal(w, "["); }
void panio_json_write_object_begin(writer_t *w) { literal(w, "{"); }
void panio_json_write_array_end(writer_t *w) { put(w, ']'); }
void panio_json_write_object_end(writer_t *w) { put(w, '}'); }
void panio_json_write_null(writer_t *w) { literal(w, "null"); }
void panio_json_write_bool(writer_t *w, bool b) { literal(w, b ? "true" : "false"); }

static const char escapes[] = "\"\\/\b\f\n\r\t";
static const char escaped[] = "\"\\/bfnrt";

static bool plain(unsigned char c) { return c >= 32 && c != '"' && c != '\\'; }

static void quoted(writer_t *w, const char *str, size_t len) {
  const char *hex = "0123456789ABCDEF";
  literal(w, "\"");
  /* Even without escapes, this many input bytes already overflow the output. */
  size_t limit = w->cap - w->len;
  if (len > limit) len = limit;
  for (size_t i = 0; i < len && !w->overflow;) {
    unsigned char c = str[i++];
    if (plain(c)) {
      size_t start = i - 1;
      while (i < len && plain(str[i])) i++;
      append(w, str + start, i - start);
      continue;
    }
    const char *p = c ? strchr(escapes, c) : NULL;
    if (p) {
      put(w, '\\');
      put(w, escaped[p - escapes]);
    } else {
      put(w, '\\');
      put(w, 'u');
      put(w, '0');
      put(w, '0');
      put(w, hex[c >> 4]);
      put(w, hex[c & 15]);
    }
  }
  put(w, '"');
}

void panio_json_write_string_n(writer_t *w, const char *str, uint16_t len) { quoted(w, str, len); }
void panio_json_write_string(writer_t *w, const char *str) { quoted(w, str, strlen(str)); }
void panio_json_write_key(writer_t *w, const char *key) {
  panio_json_write_string(w, key);
  put(w, ':');
}

void panio_json_write_i64(writer_t *w, int64_t n) {
  prefix(w);
  if (n < 0) put(w, '-');
  uint64_t magnitude = n < 0 ? 0u - (uint64_t)n : (uint64_t)n;
  char digits[20];
  unsigned i = 0;
  do {
    digits[i++] = (char)('0' + magnitude % 10);
    magnitude /= 10;
  } while (magnitude);
  while (i) put(w, digits[--i]);
}

void panio_json_write_i32(writer_t *w, int32_t n) { panio_json_write_i64(w, n); }
void panio_json_write_u32(writer_t *w, uint32_t n) { panio_json_write_i64(w, n); }

/* Six significant digits, with the %g decimal/exponent cutoff, without libc float formatting. */
static int significant(double n, char *digits) {
  int exponent = 5;
  while (n >= 1000000) {
    n /= 10;
    exponent++;
  }
  while (n < 100000) {
    n *= 10;
    exponent--;
  }
  uint32_t rounded = (uint32_t)n;
  double tail = n - rounded;
  if (tail > 0.5 || (tail == 0.5 && (rounded & 1))) rounded++;
  if (rounded == 1000000) {
    rounded = 100000;
    exponent++;
  }
  for (int i = 5; i >= 0; i--) {
    digits[i] = (char)('0' + rounded % 10);
    rounded /= 10;
  }
  return exponent;
}

void panio_json_write_f32(writer_t *w, float n) {
  if (!isfinite(n)) {
    panio_json_write_null(w);
    return;
  }
  if (n == 0) {
    literal(w, "0");
    return;
  }
  prefix(w);
  if (n < 0) put(w, '-');
  char digits[6];
  int exp = significant(n < 0 ? -n : n, digits);
  bool scientific = exp < -4 || exp >= 6;
  int point = scientific ? 1 : exp + 1;
  int end = 6;
  while (end > 1 && end > point && digits[end - 1] == '0') end--;
  if (point <= 0) put(w, '0');
  for (int i = point < 0 ? point : 0; i < end; i++) {
    if (i == point) put(w, '.');
    put(w, i < 0 ? '0' : digits[i]);
  }
  if (scientific) {
    put(w, 'e');
    put(w, exp < 0 ? '-' : '+');
    if (exp < 0) exp = -exp;
    put(w, (char)('0' + exp / 10));
    put(w, (char)('0' + exp % 10));
  }
}

static bool fail(scanner_t *s, panio_json_err_t err) {
  if (!s->err) s->err = err;
  return false;
}

static bool invalid(scanner_t *s) { return fail(s, PANIO_JSON_INVALID_JSON); }

static char peek(const scanner_t *s) { return s->pos < s->len ? s->src[s->pos] : '\0'; }

static bool space(char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; }

static char token(scanner_t *s) {
  while (space(peek(s))) s->pos++;
  return peek(s);
}

static bool eat(scanner_t *s, char c) {
  if (peek(s) != c) return false;
  s->pos++;
  return true;
}

static bool mismatch(scanner_t *s) {
  char c = peek(s);
  if (!c || !strchr("[{\"ntf-0123456789", c)) return invalid(s);
  return fail(s, PANIO_JSON_TYPE_MISMATCH);
}

static bool boundary(scanner_t *s) {
  char c = peek(s);
  return s->pos == s->len || space(c) || c == ',' || c == ']' || c == '}' || invalid(s);
}

static bool begin(scanner_t *s, char c) {
  if (s->err) return false;
  token(s);
  return eat(s, c) || mismatch(s);
}

static bool next(scanner_t *s, char open, char close) {
  if (s->err) return false;
  bool first = s->pos && s->src[s->pos - 1] == open;
  if (token(s) == close) return false;
  if (!first && !eat(s, ',')) return invalid(s);
  char c = token(s);
  if (!c || c == close || c == ',' || (open == '{' && c != '"')) return invalid(s);
  return true;
}

static bool end(scanner_t *s, char c) {
  if (s->err) return false;
  token(s);
  return (eat(s, c) && boundary(s)) || invalid(s);
}

bool panio_json_object_begin(scanner_t *s) { return begin(s, '{'); }
bool panio_json_object_next(scanner_t *s) { return next(s, '{', '}'); }
bool panio_json_object_end(scanner_t *s) { return end(s, '}'); }
bool panio_json_array_begin(scanner_t *s) { return begin(s, '['); }
bool panio_json_array_next(scanner_t *s) { return next(s, '[', ']'); }
bool panio_json_array_end(scanner_t *s) { return end(s, ']'); }

static bool hex4(scanner_t *s, uint32_t *value) {
  uint32_t n = 0;
  for (unsigned i = 0; i < 4; i++) {
    char c = peek(s);
    n *= 16;
    if (c >= '0' && c <= '9')
      n += c - '0';
    else if (c >= 'a' && c <= 'f')
      n += c - 'a' + 10;
    else if (c >= 'A' && c <= 'F')
      n += c - 'A' + 10;
    else
      return invalid(s);
    s->pos++;
  }
  *value = n;
  return true;
}

static bool unicode_escape(scanner_t *s, uint32_t *cp) {
  if (!hex4(s, cp)) return false;
  if (*cp < 0xd800 || *cp > 0xdfff) return true;
  if (*cp > 0xdbff || !eat(s, '\\') || !eat(s, 'u')) return invalid(s);
  uint32_t low;
  if (!hex4(s, &low) || low < 0xdc00 || low > 0xdfff) return invalid(s);
  *cp = 0x10000 + ((*cp - 0xd800) << 10) + low - 0xdc00;
  return true;
}

static void utf8(writer_t *w, uint32_t cp) {
  if (cp < 128) {
    put(w, (char)cp);
    return;
  }
  unsigned count = 1u + (cp >= 0x800) + (cp >= 0x10000);
  put(w, (char)((0xffu << (7 - count)) | (cp >> (6 * count))));
  while (count) {
    count--;
    put(w, (char)(0x80 | ((cp >> (6 * count)) & 63)));
  }
}

static bool escape(scanner_t *s, writer_t *w) {
  if (eat(s, 'u')) {
    uint32_t cp;
    if (!unicode_escape(s, &cp)) return false;
    if (w) utf8(w, cp);
    return true;
  }
  const char *p = strchr(escaped, peek(s));
  if (!p || !*p) return invalid(s);
  if (w) put(w, escapes[p - escaped]);
  s->pos++;
  return true;
}

static bool string(scanner_t *s, char *out, uint16_t cap, bool *truncated) {
  if (!begin(s, '"')) return false;
  writer_t w;
  panio_json_writer_init(&w, out, out ? cap : 0);
  while (!eat(s, '"')) {
    if (eat(s, '\\')) {
      if (!escape(s, out ? &w : NULL)) return false;
      continue;
    }
    uint16_t start = s->pos;
    while (plain(peek(s))) s->pos++;
    if (out) append(&w, s->src + start, s->pos - start);
    if ((unsigned char)peek(s) < 32) return invalid(s);
    if (!panio_utf8_valid(s->src + start, s->pos - start)) return invalid(s);
  }
  if (out && w.overflow && w.len) {
    uint16_t lead = w.len - 1;
    while (lead && (out[lead] & 0xc0) == 0x80) lead--;
    uint8_t c = (uint8_t)out[lead];
    int expected = 1 + (c >= 0xc0) + (c >= 0xe0) + (c >= 0xf0);
    if (w.len - lead < expected) {
      w.len = lead;
      out[w.len] = '\0';
    }
  }
  s->string_len = w.len;
  if (truncated) *truncated = w.overflow;
  else if (out && w.overflow) return fail(s, PANIO_JSON_BUFFER_OVERFLOW);
  return true;
}

bool panio_json_string(scanner_t *s, char *out, uint16_t cap) {
  return string(s, out, cap, NULL) && boundary(s);
}

bool panio_json_key(scanner_t *s, char *out, uint16_t cap) {
  return panio_json_key_fit(s, out, cap, NULL);
}

bool panio_json_key_fit(scanner_t *s, char *out, uint16_t cap, bool *truncated) {
  if (token(s) != '"' || !string(s, out, cap, truncated)) return invalid(s);
  token(s);
  return eat(s, ':') || invalid(s);
}

static bool word(scanner_t *s, const char *literal) {
  while (*literal)
    if (!eat(s, *literal++)) return invalid(s);
  return boundary(s);
}

bool panio_json_bool(scanner_t *s, bool *out) {
  if (s->err) return false;
  char c = token(s);
  if (c != 't' && c != 'f') return mismatch(s);
  if (!word(s, c == 't' ? "true" : "false")) return false;
  *out = c == 't';
  return true;
}

bool panio_json_null(scanner_t *s) {
  if (s->err) return false;
  if (token(s) != 'n') return mismatch(s);
  return word(s, "null");
}

static bool digit(char c) { return c >= '0' && c <= '9'; }

static bool digits(scanner_t *s) {
  if (!digit(peek(s))) return invalid(s);
  while (digit(peek(s))) s->pos++;
  return true;
}

static bool number(scanner_t *s) {
  if (s->err) return false;
  char c = token(s);
  if (c != '-' && !digit(c)) return mismatch(s);
  eat(s, '-');
  if (!eat(s, '0') && !digits(s)) return false;
  if (eat(s, '.') && !digits(s)) return false;
  if (eat(s, 'e') || eat(s, 'E')) {
    if (!eat(s, '-')) eat(s, '+');
    if (!digits(s)) return false;
  }
  return boundary(s);
}

static bool integer(scanner_t *s, int64_t min, int64_t max, int64_t *out) {
  bool neg = token(s) == '-';
  uint16_t start = s->pos + neg;
  if (!number(s)) return false;
  uint64_t limit = neg ? 0u - (uint64_t)min : (uint64_t)max;
  uint64_t n = 0;
  for (uint16_t i = start; i < s->pos; i++) {
    unsigned d = (unsigned)(s->src[i] - '0');
    if (d > 9 || n > limit / 10 || (n == limit / 10 && d > limit % 10))
      return fail(s, PANIO_JSON_TYPE_MISMATCH);
    n = 10 * n + d;
  }
  if (n > INT64_MAX)
    *out = INT64_MIN;
  else
    *out = neg ? -(int64_t)n : (int64_t)n;
  return true;
}

bool panio_json_i64(scanner_t *s, int64_t *out) { return integer(s, INT64_MIN, INT64_MAX, out); }

bool panio_json_i32(scanner_t *s, int32_t *out) {
  int64_t n;
  if (!integer(s, INT32_MIN, INT32_MAX, &n)) return false;
  *out = (int32_t)n;
  return true;
}

bool panio_json_u32(scanner_t *s, uint32_t *out) {
  int64_t n;
  if (!integer(s, 0, UINT32_MAX, &n)) return false;
  *out = (uint32_t)n;
  return true;
}

static int32_t exponent(const char *p, const char *end) {
  bool neg = *p == '-';
  if (neg || *p == '+') p++;
  int32_t n = 0;
  while (p < end && n < 100000) n = 10 * n + (*p++ - '0');
  return neg ? -n : n;
}

bool panio_json_f32(scanner_t *s, float *out) {
  bool neg = token(s) == '-';
  uint16_t start = s->pos + neg;
  if (!number(s)) return false;
  double n = 0;
  int32_t scale = 0;
  bool fraction = false;
  for (uint16_t i = start; i < s->pos; i++) {
    char c = s->src[i];
    if (c == '.') {
      fraction = true;
    } else if (digit(c)) {
      if (n < 1e16)
        n = 10 * n + (c - '0');
      else
        scale++;
      if (fraction) scale--;
    } else {
      scale += exponent(s->src + i + 1, s->src + s->pos);
      break;
    }
  }
  if (!n || scale < -64)
    n = 0;
  else {
    if (scale > 38) return fail(s, PANIO_JSON_TYPE_MISMATCH);
    for (; scale > 0; scale--) n *= 10;
    for (; scale < 0; scale++) n /= 10;
    /* Halfway between the largest binary32 and 2^128. */
    if (n >= 0x1.ffffffp127) return fail(s, PANIO_JSON_TYPE_MISMATCH);
    if (n > FLT_MAX) n = FLT_MAX;
  }
  *out = (float)(neg ? -n : n);
  return true;
}

static bool scalar(scanner_t *s, char c) {
  bool b;
  if (c == '"') return panio_json_string(s, NULL, 0);
  if (c == 'n') return panio_json_null(s);
  if (c == 't' || c == 'f') return panio_json_bool(s, &b);
  if (c == '-' || digit(c)) return number(s);
  return invalid(s);
}

bool panio_json_skip_value(scanner_t *s) {
  char stack[16];
  unsigned depth = 0;
  if (s->err) return false;
  do {
    char c = token(s);
    if (c == '[' || c == '{') {
      if (depth == sizeof stack) return invalid(s);
      stack[depth++] = c;
      s->pos++;
    } else if (!scalar(s, c)) {
      return false;
    }
    while (depth) {
      bool object = stack[depth - 1] == '{';
      char close = object ? '}' : ']';
      if (next(s, stack[depth - 1], close)) {
        if (object && !panio_json_key(s, NULL, 0)) return false;
        break;
      }
      if (!end(s, close)) return false;
      depth--;
    }
  } while (depth);
  return true;
}

panio_json_err_t panio_json_finish(scanner_t *s, bool fields_present) {
  token(s);
  if (s->pos != s->len) invalid(s);
  if (!fields_present) fail(s, PANIO_JSON_MISSING_FIELD);
  return s->err;
}
#else
typedef int panio_json_unused_t;
#endif
