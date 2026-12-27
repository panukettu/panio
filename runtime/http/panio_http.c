#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
#include "panio_http.h"

#include <string.h>

typedef panio_http_slice_t slice_t;

static slice_t take(slice_t *s, char delim) {
  if (!s->len) return *s;
  const char *p = memchr(s->ptr, delim, s->len);
  uint16_t n = p ? (uint16_t)(p - s->ptr) : s->len;
  slice_t part = {s->ptr, n};
  uint16_t used = n + (p != NULL);
  s->ptr += used;
  s->len -= used;
  return part;
}

static slice_t trim(slice_t s) {
  while (s.len && (*s.ptr == ' ' || *s.ptr == '\t')) {
    s.ptr++;
    s.len--;
  }
  while (s.len && (s.ptr[s.len - 1] == ' ' || s.ptr[s.len - 1] == '\t')) s.len--;
  return s;
}

static char lower(char c) { return c >= 'A' && c <= 'Z' ? (char)(c + 'a' - 'A') : c; }

static bool equals(slice_t s, const char *name) {
  for (uint16_t i = 0; i < s.len; i++) {
    if (!name[i] || lower(s.ptr[i]) != lower(name[i])) return false;
  }
  return name[s.len] == '\0';
}

static bool request_line(panio_http_req_t *req, slice_t line) {
  static const char methods[][8] = {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"};
  slice_t method = take(&line, ' ');
  unsigned i = 0;
  while (i < sizeof methods / sizeof *methods) {
    if (method.len == strlen(methods[i]) && !memcmp(method.ptr, methods[i], method.len)) break;
    i++;
  }
  if (i == sizeof methods / sizeof *methods) return false;
  req->method = (panio_http_server_method_t)i;
  req->url = take(&line, ' ');
  if (line.len != 8 || memcmp(line.ptr, "HTTP/1.1", 8)) return false;
  if (!req->url.len) return false;
  if (*req->url.ptr != '/' &&
      !(req->method == PANIO_HTTP_SERVER_OPTIONS && req->url.len == 1 && *req->url.ptr == '*'))
    return false;
  for (i = 0; i < req->url.len; i++) {
    unsigned char c = req->url.ptr[i];
    if (c <= 32 || c == 127 || c == '#') return false;
  }
  req->query = req->url;
  req->path = take(&req->query, '?');
  return true;
}

static bool field_name(slice_t name) {
  for (uint16_t i = 0; i < name.len; i++) {
    char c = lower(name.ptr[i]);
    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) continue;
    if (!c || !strchr("!#$%&'*+-.^_|~\x60", c)) return false;
  }
  return name.len != 0;
}

static bool next_field(slice_t *fields, slice_t *name, slice_t *value) {
  slice_t line = take(fields, '\n');
  if (!line.len || line.ptr[line.len - 1] != '\r') return false;
  line.len--;
  uint16_t n = line.len;
  *name = take(&line, ':');
  if (name->len == n || !field_name(*name)) return false;
  *value = trim(line);
  return true;
}

bool panio_http_req_header(const panio_http_req_t *req, const char *name, const char **out_val,
                           uint16_t *out_len) {
  slice_t fields = req->headers, key, value;
  while (fields.len && next_field(&fields, &key, &value)) {
    if (!equals(key, name)) continue;
    *out_val = value.ptr;
    *out_len = value.len;
    return true;
  }
  return false;
}

bool panio_http_header_has_token(slice_t value, const char *token) {
  while (value.len) {
    if (equals(trim(take(&value, ',')), token)) return true;
  }
  return false;
}

static uint16_t content_length(panio_http_req_t *req, slice_t value) {
  if (!value.len) return 400;
  uint32_t n = 0;
  for (uint16_t i = 0; i < value.len; i++) {
    unsigned digit = (unsigned)(value.ptr[i] - '0');
    if (digit > 9) return 400;
    if (n <= UINT16_MAX) n = 10 * n + digit;
  }
  if (n > (uint32_t)(req->rx_cap - req->header_len)) return 413;
  req->content_length = (uint16_t)n;
  return 0;
}

static uint16_t parse_headers(panio_http_req_t *req) {
  slice_t fields = {(const char *)req->rx_buf, (uint16_t)(req->header_len - 2)};
  slice_t line = take(&fields, '\n');
  if (!line.len) return 400;
  line.len--;
  if (!request_line(req, line)) return 400;
  req->headers = fields;
  bool length = false, host = false;
  while (fields.len) {
    slice_t name, value;
    if (!next_field(&fields, &name, &value)) return 400;
    if (equals(name, "Content-Length")) {
      if (length) return 400;
      length = true;
      uint16_t status = content_length(req, value);
      if (status) return status;
    } else if (equals(name, "Transfer-Encoding")) {
      return 501;
    } else if (equals(name, "Host")) {
      if (host || !value.len) return 400;
      host = true;
    } else if (equals(name, "Connection")) {
      req->connection_close |= panio_http_header_has_token(value, "close");
      req->connection_upgrade |= panio_http_header_has_token(value, "upgrade");
    }
  }
  return host ? 0 : 400;
}

void panio_http_req_init(panio_http_req_t *req, uint8_t *rx_buf, uint16_t rx_cap) {
  *req = (panio_http_req_t){.rx_buf = rx_buf, .rx_cap = rx_cap};
}

uint16_t panio_http_req_feed(panio_http_req_t *req, uint16_t added) {
  if (added > req->rx_cap - req->rx_len) return req->header_len ? 413 : 431;
  const uint8_t *buf = req->rx_buf;
  uint16_t start = req->rx_len;
  req->rx_len += added;
  if (!req->header_len) {
    for (uint16_t i = start; i < req->rx_len; i++) {
      uint8_t c = buf[i];
      if ((c == '\n') != (i && buf[i - 1] == '\r')) return 400;
      if ((c < 32 && c != '\r' && c != '\n' && c != '\t') || c == 127) return 400;
      if (c != '\n' || i < 3 || memcmp(buf + i - 3, "\r\n\r\n", 4)) continue;
      req->header_len = i + 1;
      uint16_t err = parse_headers(req);
      if (err) return err;
      break;
    }
  }
  if (!req->header_len) return req->rx_len == req->rx_cap ? 431 : 0;
  if (req->rx_len - req->header_len < req->content_length) return 0;
  req->body = (slice_t){(const char *)buf + req->header_len, req->content_length};
  return 200;
}

uint16_t panio_http_req_poll(panio_http_req_t *req, uint8_t slot, uint32_t timeout_ms,
                             uint8_t task_id) {
  if (req->err == PANIO_TCP_TIMEOUT) return 408;
  if (req->err != PANIO_TCP_OK) return 400;
  uint16_t status = panio_http_req_feed(req, req->received);
  if (status) return status;
  panio_err_t err =
      panio_hal_tcp_recv_async(slot, req->rx_buf + req->rx_len, req->rx_cap - req->rx_len,
                               timeout_ms, &req->received, task_id, &req->err);
  if (err == PANIO_OK) return 0;
  req->err = PANIO_TCP_IO_ERROR;
  return 500;
}

bool panio_http_send_poll(panio_http_send_t *send, uint8_t slot, uint8_t task_id) {
  if (send->err != PANIO_TCP_OK || !send->remaining) return true;
  uint16_t n = send->remaining > 1460 ? 1460 : (uint16_t)send->remaining;
  uint8_t flags = send->flags;
  if (send->remaining > n) flags |= PANIO_TCP_SEND_MORE;
  if (panio_hal_tcp_send_async(slot, send->data, n, flags, task_id, &send->err) != PANIO_OK) {
    send->err = PANIO_TCP_IO_ERROR;
    return true;
  }
  send->data += n;
  send->remaining -= n;
  return false;
}

static int hex_digit(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  c = lower(c);
  return c >= 'a' && c <= 'f' ? c - 'a' + 10 : -1;
}

static int32_t decode(slice_t src, bool form, const char *match, char *out, uint16_t cap) {
  uint16_t n = 0;
  for (uint16_t i = 0; i < src.len; i++) {
    char c = src.ptr[i];
    if (c == '%') {
      if (src.len - i < 3) return -1;
      int high = hex_digit(src.ptr[++i]);
      int low = hex_digit(src.ptr[++i]);
      if (high < 0 || low < 0) return -1;
      c = (char)(16 * high + low);
    } else if (form && c == '+') {
      c = ' ';
    }
    if (match) {
      if (!match[n] || match[n] != c) return -1;
    } else {
      if (n == cap) return -1;
      out[n] = c;
    }
    n++;
  }
  if (match) return match[n] ? -1 : (int32_t)n;
  return panio_utf8_valid(out, n) ? (int32_t)n : -1;
}

bool panio_http_req_query(const panio_http_req_t *req, const char *name, char *out_buf,
                          uint16_t out_cap, uint16_t *out_len) {
  if (!out_cap) return false;
  slice_t query = req->query;
  while (query.len) {
    slice_t pair = take(&query, '&');
    if (!pair.len) continue;
    slice_t key = take(&pair, '=');
    if (decode(key, true, name, NULL, 0) < 0) continue;
    int32_t n = decode(pair, true, NULL, out_buf, out_cap - 1);
    if (n < 0) return false;
    *out_len = (uint16_t)n;
    out_buf[n] = '\0';
    return true;
  }
  return false;
}

bool panio_http_match_route(slice_t url, const char *const *segments, uint16_t count,
                            slice_t *params, uint16_t param_cap, char *scratch, uint16_t cap) {
  slice_t path = take(&url, '?');
  path = take(&path, '#');
  if (!path.len || path.ptr[0] != '/') return false;
  path.ptr++;
  path.len--;
  if (path.len && path.ptr[path.len - 1] == '/') return false;
  for (uint16_t i = 0; i < count; i++) {
    if (!path.len) return false;
    slice_t part = take(&path, '/');
    if (segments[i]) {
      if (decode(part, false, segments[i], NULL, 0) < 0) return false;
    } else {
      if (!param_cap) return false;
      int32_t n = decode(part, false, NULL, scratch, cap);
      if (n <= 0) return false;
      *params++ = (slice_t){scratch, (uint16_t)n};
      param_cap--;
      scratch += n;
      cap -= n;
    }
  }
  return !path.len;
}

typedef struct {
  char *buf;
  size_t cap, len;
} writer_t;

static void append(writer_t *w, const char *s, size_t n) {
  if (n >= w->cap - w->len) {
    w->len = w->cap;
    return;
  }
  memcpy(w->buf + w->len, s, n);
  w->len += n;
}

static void text(writer_t *w, const char *s) { append(w, s, strlen(s)); }

static size_t finish(writer_t *w) {
  if (w->len == w->cap) return 0;
  w->buf[w->len] = '\0';
  return w->len;
}

static void decimal(writer_t *w, uintmax_t n) {
  char digits[3 * sizeof n];
  size_t i = sizeof digits;
  do {
    digits[--i] = (char)('0' + n % 10);
    n /= 10;
  } while (n);
  append(w, digits + i, sizeof digits - i);
}

static const char *reason(uint16_t status) {
  switch (status) {
    case 200: return "OK";
    case 201: return "Created";
    case 202: return "Accepted";
    case 204: return "No Content";
    case 301: return "Moved Permanently";
    case 302: return "Found";
    case 303: return "See Other";
    case 304: return "Not Modified";
    case 307: return "Temporary Redirect";
    case 308: return "Permanent Redirect";
    case 400: return "Bad Request";
    case 401: return "Unauthorized";
    case 403: return "Forbidden";
    case 404: return "Not Found";
    case 405: return "Method Not Allowed";
    case 408: return "Request Timeout";
    case 409: return "Conflict";
    case 413: return "Payload Too Large";
    case 415: return "Unsupported Media Type";
    case 426: return "Upgrade Required";
    case 431: return "Request Header Fields Too Large";
    case 500: return "Internal Server Error";
    case 501: return "Not Implemented";
    case 503: return "Service Unavailable";
    default: return "";
  }
}

static bool extra_fields(writer_t *w, const char *extra, bool cache) {
  while (extra && *extra) {
    size_t n = strcspn(extra, "\r\n");
    if (n > UINT16_MAX || (extra[n] && (extra[n] != '\r' || extra[n + 1] != '\n'))) return false;
    slice_t line = {extra, (uint16_t)n};
    slice_t name = take(&line, ':');
    if (name.len == n || !field_name(name) || equals(name, "Connection") ||
        equals(name, "Content-Length") || equals(name, "Transfer-Encoding"))
      return false;
    if (equals(name, "Cache-Control")) cache = false;
    append(w, extra, n);
    text(w, "\r\n");
    extra += n;
    if (*extra) extra += 2;
  }
  if (cache) text(w, "Cache-Control: no-cache\r\n");
  return true;
}

size_t panio_http_write_status(char *buf, size_t cap, uint16_t status, const char *content_type,
                               const char *extra_headers, size_t body_len, bool is_chunked,
                               bool is_gzip, const char *etag) {
  if (status < 100 || status > 599 || (content_type && strpbrk(content_type, "\r\n")) ||
      (etag && strpbrk(etag, "\r\n")))
    return 0;
  writer_t w = {buf, cap, 0};
  text(&w, "HTTP/1.1 ");
  decimal(&w, status);
  text(&w, " ");
  text(&w, reason(status));
  text(&w, "\r\nConnection: close\r\n");
  if (content_type) {
    text(&w, "Content-Type: ");
    text(&w, content_type);
    text(&w, "\r\n");
  }
  if (status >= 200 && status != 204 && status != 304) {
    if (is_chunked) {
      text(&w, "Transfer-Encoding: chunked\r\n");
    } else {
      text(&w, "Content-Length: ");
      decimal(&w, body_len);
      text(&w, "\r\n");
    }
  }
  if (is_gzip) text(&w, "Content-Encoding: gzip\r\n");
  if (etag) {
    text(&w, "ETag: ");
    text(&w, etag);
    text(&w, "\r\n");
  }
  if (!extra_fields(&w, extra_headers, etag != NULL)) return 0;
  text(&w, "\r\n");
  return finish(&w);
}

size_t panio_http_chunk_write(char *buf, size_t cap, const void *payload, size_t len) {
  char digits[2 * sizeof len];
  size_t i = sizeof digits;
  for (size_t n = len; n; n >>= 4) digits[--i] = "0123456789abcdef"[n & 15];
  size_t count = sizeof digits - i;
  if (!len || len > cap || cap - len < count + 4) return 0;
  memmove(buf + count + 2, payload, len);
  memcpy(buf, digits + i, count);
  memcpy(buf + count, "\r\n", 2);
  memcpy(buf + count + 2 + len, "\r\n", 2);
  return count + len + 4;
}

size_t panio_http_chunk_end(char *buf, size_t cap) {
  if (cap < 5) return 0;
  memcpy(buf, "0\r\n\r\n", 5);
  return 5;
}

size_t panio_http_sse_write(char *buf, size_t cap, const char *event, const char *id,
                            const uint32_t *retry_ms, const char *data) {
  writer_t w = {buf, cap, 0};
  if (event) {
    if (strpbrk(event, "\r\n")) return 0;
    text(&w, "event: ");
    text(&w, event);
    text(&w, "\n");
  }
  if (id) {
    if (strpbrk(id, "\r\n")) return 0;
    text(&w, "id: ");
    text(&w, id);
    text(&w, "\n");
  }
  if (retry_ms) {
    text(&w, "retry: ");
    decimal(&w, *retry_ms);
    text(&w, "\n");
  }
  for (;;) {
    size_t n = strcspn(data, "\r\n");
    text(&w, "data: ");
    append(&w, data, n);
    text(&w, "\n");
    data += n;
    if (!*data) break;
    if (*data++ == '\r' && *data == '\n') data++;
  }
  text(&w, "\n");
  return finish(&w);
}
#else
typedef int panio_http_unused_t;
#endif
