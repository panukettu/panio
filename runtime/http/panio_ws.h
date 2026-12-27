#ifndef PANIO_WS_H
#define PANIO_WS_H

#if defined(PANIO_USE_WS) && PANIO_USE_WS
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "panio_http.h"

bool panio_ws_accept_key(const char *client_key, size_t client_key_len, char out[29]);
#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
/* Returns 0 on invalid upgrade or insufficient room for the response and its trailing NUL. */
size_t panio_ws_write_upgrade(char *buf, size_t cap, const panio_http_req_t *req);
#endif

typedef enum {
  PANIO_WS_MORE = 0,
  PANIO_WS_TEXT = 1,
  PANIO_WS_BINARY = 2,
  PANIO_WS_CLOSE = 8,
  PANIO_WS_PING = 9,
  PANIO_WS_PONG = 10,
  PANIO_WS_REPLY,
  PANIO_WS_CLOSED
} panio_ws_result_t;

typedef struct {
  uint8_t *data;
  size_t cap, len;
  uint8_t reply[127], reply_len;
  uint8_t header[14], used, fragment;
  size_t frame_len, offset;
} panio_ws_t;

void panio_ws_init(panio_ws_t *ws, uint8_t *data, size_t cap);
/* src may start at data + len for in-place decoding. On TEXT/BINARY, read data[0..len).
 * On REPLY/CLOSED send reply[0..reply_len) before continuing/closing. Retain unused input. */
panio_ws_result_t panio_ws_feed(panio_ws_t *ws, const uint8_t *src, size_t len, size_t *consumed);
size_t panio_ws_encode(uint8_t *buf, size_t cap, panio_ws_result_t opcode, const void *payload,
                       size_t len);
#endif
#endif
