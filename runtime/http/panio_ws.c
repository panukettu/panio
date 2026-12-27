#if defined(PANIO_USE_WS) && PANIO_USE_WS
#include "panio_ws.h"

#include <string.h>

static uint32_t rol(uint32_t x, unsigned shift) { return (x << shift) | (x >> (32 - shift)); }

static void sha1_block(uint32_t h[5], const uint8_t block[64]) {
  uint32_t w[16], a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
  for (unsigned i = 0; i < 80; i++) {
    unsigned j = i & 15;
    if (i < 16) {
      const uint8_t *p = block + 4 * i;
      w[j] = ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
    } else {
      w[j] = rol(w[(i - 3) & 15] ^ w[(i - 8) & 15] ^ w[(i - 14) & 15] ^ w[j], 1);
    }
    uint32_t f;
    if (i < 20)
      f = ((b & c) | (~b & d)) + 0x5a827999u;
    else if (i < 40)
      f = (b ^ c ^ d) + 0x6ed9eba1u;
    else if (i < 60)
      f = ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdcu;
    else
      f = (b ^ c ^ d) + 0xca62c1d6u;
    uint32_t t = rol(a, 5) + f + e + w[j];
    e = d;
    d = c;
    c = rol(b, 30);
    b = a;
    a = t;
  }
  h[0] += a;
  h[1] += b;
  h[2] += c;
  h[3] += d;
  h[4] += e;
}

static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static void base64_digest(const uint32_t h[5], char out[29]) {
  uint32_t bits = 0;
  unsigned count = 0;
  for (unsigned i = 0; i < 20; i++) {
    bits = (bits << 8) | ((h[i / 4] >> (24 - 8 * (i % 4))) & 255);
    count += 8;
    while (count >= 6) {
      count -= 6;
      *out++ = alphabet[(bits >> count) & 63];
    }
  }
  *out++ = alphabet[(bits << 2) & 63];
  *out++ = '=';
  *out = '\0';
}

bool panio_ws_accept_key(const char *client_key, size_t client_key_len, char out[29]) {
  if (client_key_len != 24 || memcmp(client_key + 22, "==", 2)) return false;
  for (unsigned i = 0; i < 22; i++)
    if (!client_key[i] || !strchr(alphabet, client_key[i])) return false;
  if (!strchr("AQgw", client_key[21])) return false;
  uint32_t h[5] = {0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0};
  uint8_t block[64] = {0};
  memcpy(block, client_key, 24);
  memcpy(block + 24, "258EAFA5-E914-47DA-95CA-C5AB0DC85B11", 36);
  block[60] = 0x80;
  sha1_block(h, block);
  memset(block, 0, sizeof block);
  block[62] = 1;
  block[63] = 0xe0; /* 60 bytes = 480 bits */
  sha1_block(h, block);
  base64_digest(h, out);
  return true;
}

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
size_t panio_ws_write_upgrade(char *buf, size_t cap, const panio_http_req_t *req) {
  static const char head[] = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                             "Connection: Upgrade\r\nSec-WebSocket-Accept: ";
  size_t n = sizeof head - 1;
  if (cap <= n + 32 || req->method != PANIO_HTTP_SERVER_GET || !req->connection_upgrade) return 0;
  panio_http_slice_t field;
  if (!panio_http_req_header(req, "Upgrade", &field.ptr, &field.len) ||
      !panio_http_header_has_token(field, "websocket"))
    return 0;
  if (!panio_http_req_header(req, "Sec-WebSocket-Version", &field.ptr, &field.len) ||
      field.len != 2 || memcmp(field.ptr, "13", 2))
    return 0;
  if (!panio_http_req_header(req, "Sec-WebSocket-Key", &field.ptr, &field.len) ||
      !panio_ws_accept_key(field.ptr, field.len, buf + n))
    return 0;
  memcpy(buf, head, n);
  memcpy(buf + n + 28, "\r\n\r\n", 5);
  return n + 32;
}
#endif

static bool control(uint8_t opcode) { return opcode >= PANIO_WS_CLOSE; }

static bool valid_close(const uint8_t *data) {
  unsigned code = (unsigned)data[0] * 256 + data[1];
  if (code >= 3000 && code <= 4999) return true;
  return code >= 1000 && code <= 1014 && code != 1004 && code != 1005 && code != 1006;
}

size_t panio_ws_encode(uint8_t *buf, size_t cap, panio_ws_result_t opcode, const void *payload,
                       size_t len) {
  if (opcode != PANIO_WS_TEXT && opcode != PANIO_WS_BINARY && opcode != PANIO_WS_PONG &&
      opcode != PANIO_WS_PING && opcode != PANIO_WS_CLOSE)
    return 0;
  if (control(opcode) && len > 125) return 0;
  size_t ext = 0;
  if (len >= 126) ext = len > UINT16_MAX ? 8 : 2;
  if (len > cap || cap - len < 2 + ext || (uint64_t)len > INT64_MAX) return 0;
  if (opcode == PANIO_WS_TEXT && !panio_utf8_valid(payload, len)) return 0;
  if (opcode == PANIO_WS_CLOSE && len &&
      (len < 2 || !valid_close(payload) ||
       !panio_utf8_valid((const uint8_t *)payload + 2, len - 2)))
    return 0;
  if (len) memmove(buf + 2 + ext, payload, len);
  buf[0] = 0x80 | (uint8_t)opcode;
  buf[1] = (uint8_t)len;
  if (ext) buf[1] = ext == 8 ? 127 : 126;
  for (size_t i = 0; i < ext; i++) buf[1 + ext - i] = (uint8_t)((uint64_t)len >> (8 * i));
  return 2 + ext + len;
}

void panio_ws_init(panio_ws_t *ws, uint8_t *data, size_t cap) {
  *ws = (panio_ws_t){.data = data, .cap = cap};
}

static panio_ws_result_t close_error(panio_ws_t *ws, uint16_t code) {
  ws->reply[0] = 0x88;
  ws->reply[1] = 2;
  ws->reply[2] = (uint8_t)(code >> 8);
  ws->reply[3] = (uint8_t)code;
  ws->reply_len = 4;
  return PANIO_WS_CLOSED;
}

static bool valid_header(const panio_ws_t *ws) {
  uint8_t first = ws->header[0], second = ws->header[1];
  if ((first & 0x70) || !(second & 0x80)) return false;
  uint8_t op = first & 15;
  if (control(op)) return op <= PANIO_WS_PONG && (first & 128) && (second & 127) <= 125;
  if (ws->fragment) return op == 0;
  return op == PANIO_WS_TEXT || op == PANIO_WS_BINARY;
}

static uint16_t frame_size(panio_ws_t *ws, uint8_t prefix) {
  uint64_t len = ws->header[1] & 127;
  if (prefix > 2) {
    len = 0;
    for (unsigned i = 2; i < prefix; i++) len = (len << 8) | ws->header[i];
    if (len < 126 || (prefix == 10 && (len <= UINT16_MAX || len > INT64_MAX))) return 1002;
  }
  uint8_t op = ws->header[0] & 15;
  if (!control(op)) {
    if (op) ws->len = 0;
    if (len > ws->cap - ws->len) return 1009;
  }
  ws->frame_len = (size_t)len;
  ws->offset = 0;
  return 0;
}

static panio_ws_result_t complete(panio_ws_t *ws, uint8_t op) {
  ws->used = 0;
  if (op == PANIO_WS_PONG) return PANIO_WS_MORE;
  if (op == PANIO_WS_CLOSE || op == PANIO_WS_PING) {
    if (op == PANIO_WS_CLOSE && ws->frame_len) {
      if (ws->frame_len == 1 || !valid_close(ws->reply + 2)) return close_error(ws, 1002);
      if (!panio_utf8_valid(ws->reply + 4, ws->frame_len - 2)) return close_error(ws, 1007);
    }
    ws->reply[0] = op == PANIO_WS_PING ? 0x8a : 0x88;
    ws->reply[1] = (uint8_t)ws->frame_len;
    ws->reply_len = (uint8_t)(ws->frame_len + 2);
    return op == PANIO_WS_PING ? PANIO_WS_REPLY : PANIO_WS_CLOSED;
  }
  if (op) ws->fragment = op;
  if (!(ws->header[0] & 128)) return PANIO_WS_MORE;
  op = ws->fragment;
  ws->fragment = 0;
  if (op == PANIO_WS_TEXT && !panio_utf8_valid(ws->data, ws->len)) return close_error(ws, 1007);
  return (panio_ws_result_t)op;
}

panio_ws_result_t panio_ws_feed(panio_ws_t *ws, const uint8_t *src, size_t len, size_t *consumed) {
  *consumed = 0;
  ws->reply_len = 0;
  while (*consumed < len) {
    while (ws->used < 2 && *consumed < len) ws->header[ws->used++] = src[(*consumed)++];
    if (ws->used < 2) break;
    if (!valid_header(ws)) return close_error(ws, 1002);
    uint8_t n = ws->header[1] & 127;
    uint8_t prefix = 2;
    if (n >= 126) prefix = n == 126 ? 4 : 10;
    while (ws->used < prefix && *consumed < len) ws->header[ws->used++] = src[(*consumed)++];
    if (ws->used < prefix) break;
    if (ws->used == prefix) {
      uint16_t code = frame_size(ws, prefix);
      if (code) return close_error(ws, code);
    }
    while (ws->used < prefix + 4 && *consumed < len) ws->header[ws->used++] = src[(*consumed)++];
    if (ws->used < prefix + 4) break;
    uint8_t op = ws->header[0] & 15;
    while (ws->offset < ws->frame_len && *consumed < len) {
      uint8_t c = src[(*consumed)++] ^ ws->header[prefix + (ws->offset & 3)];
      if (control(op))
        ws->reply[ws->offset + 2] = c;
      else
        ws->data[ws->len++] = c;
      ws->offset++;
    }
    if (ws->offset < ws->frame_len) break;
    panio_ws_result_t result = complete(ws, op);
    if (result != PANIO_WS_MORE) return result;
  }
  return PANIO_WS_MORE;
}
#else
typedef int panio_ws_unused_t;
#endif
