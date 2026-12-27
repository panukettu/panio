#ifndef PANIO_HTTP_H
#define PANIO_HTTP_H

#include "panio_hal.h"

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP

typedef enum {
  PANIO_HTTP_SERVER_GET,
  PANIO_HTTP_SERVER_POST,
  PANIO_HTTP_SERVER_PUT,
  PANIO_HTTP_SERVER_PATCH,
  PANIO_HTTP_SERVER_DELETE,
  PANIO_HTTP_SERVER_HEAD,
  PANIO_HTTP_SERVER_OPTIONS
} panio_http_server_method_t;

typedef struct {
  const char *ptr;
  uint16_t len;
} panio_http_slice_t;

typedef struct {
  uint8_t *rx_buf;
  uint16_t rx_cap, rx_len, header_len, content_length;
  panio_http_server_method_t method;
  panio_http_slice_t url, path, query, headers, body;
  bool connection_close, connection_upgrade;
  uint16_t received;
  panio_tcp_err_t err;
} panio_http_req_t;

void panio_http_req_init(panio_http_req_t *req, uint8_t *rx_buf, uint16_t rx_cap);
/* Append at rx_buf + rx_len, then feed the byte count. Both APIs return 0 while pending,
 * 200 for a complete request or the HTTP error status. Slices borrow rx_buf. */
uint16_t panio_http_req_feed(panio_http_req_t *req, uint16_t added);
uint16_t panio_http_req_poll(panio_http_req_t *req, uint8_t slot, uint32_t timeout_ms,
                             uint8_t task_id);
bool panio_http_req_header(const panio_http_req_t *req, const char *name, const char **out_val,
                           uint16_t *out_len);
bool panio_http_header_has_token(panio_http_slice_t value, const char *token);
bool panio_http_req_query(const panio_http_req_t *req, const char *name, char *out_buf,
                          uint16_t out_cap, uint16_t *out_len);

/* Supply route segments in table order, with NULL for each [param]. On a match, params
 * contains one decoded slice per [param], in order, borrowing scratch without terminators. */
bool panio_http_match_route(panio_http_slice_t url, const char *const *segments, uint16_t count,
                            panio_http_slice_t *params, uint16_t param_cap, char *scratch,
                            uint16_t cap);

typedef struct {
  const uint8_t *data;
  size_t remaining;
  uint8_t flags;
  panio_tcp_err_t err;
} panio_http_send_t;

/* Poll again after each wake until true, then inspect err. */
bool panio_http_send_poll(panio_http_send_t *send, uint8_t slot, uint8_t task_id);

/* Writers return wire length, or 0 on failure. Head and SSE also reserve a trailing NUL.
 * extra_headers is a sequence of CRLF-separated fields. etag includes its quotes. */
size_t panio_http_write_status(char *buf, size_t cap, uint16_t status, const char *content_type,
                               const char *extra_headers, size_t body_len, bool is_chunked,
                               bool is_gzip, const char *etag);
size_t panio_http_chunk_write(char *buf, size_t cap, const void *payload, size_t len);
size_t panio_http_chunk_end(char *buf, size_t cap);
size_t panio_http_sse_write(char *buf, size_t cap, const char *event, const char *id,
                            const uint32_t *retry_ms, const char *data);
#endif

#if (defined(PANIO_USE_HTTP) && PANIO_USE_HTTP) || (defined(PANIO_USE_WS) && PANIO_USE_WS)
static inline bool panio_utf8_valid(const void *src, size_t len) {
  const uint8_t *p = src;
  while (len) {
    uint8_t c = *p++;
    len--;
    if (c < 0x80) continue;
    if (c < 0xc2 || c > 0xf4) return false;
    unsigned n = 1u + (c >= 0xe0) + (c >= 0xf0);
    if (len < n || (c == 0xe0 && *p < 0xa0) || (c == 0xed && *p >= 0xa0) ||
        (c == 0xf0 && *p < 0x90) || (c == 0xf4 && *p >= 0x90))
      return false;
    len -= n;
    while (n--)
      if ((*p++ & 0xc0) != 0x80) return false;
  }
  return true;
}
#endif
#endif
