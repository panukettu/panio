#include "posix_net.h"
#include "panio_http.h"
#include "panio_json.h"
#include "panio_rt.h"
#include "panio_ws.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef SERVER_SLOTS
#define SERVER_SLOTS 2
#endif

typedef enum { LISTEN, REQUEST, IDLE_STREAM, FLOOD, WS_INPUT, WS_READ, CLOSE, STOP } phase_t;

typedef struct {
  phase_t phase;
  uint8_t rx[4096], message[4096];
  char tx[4608];
  panio_http_req_t req;
  panio_http_send_t send;
  panio_ws_t ws;
  panio_tcp_err_t err;
  uint16_t pos, size;
} session_t;

static void send_bytes(session_t *s, size_t n, phase_t next) {
  assert(n && n <= sizeof s->tx);
  s->send = (panio_http_send_t){
      .data = (const uint8_t *)s->tx, .remaining = n, .flags = PANIO_TCP_SEND_COPY};
  s->phase = next;
}

static bool path(session_t *s, const char *name) {
  return strlen(name) == s->req.path.len && !memcmp(s->req.path.ptr, name, s->req.path.len);
}

static void response(session_t *s, uint16_t code, const char *type, const char *body, size_t len) {
  size_t n =
      panio_http_write_status(s->tx, sizeof s->tx, code, type, NULL, len, false, false, NULL);
  assert(n && n + len <= sizeof s->tx);
  memcpy(s->tx + n, body, len);
  send_bytes(s, n + len, CLOSE);
}

static void hello(session_t *s, panio_http_slice_t id) {
  char name[64], json[256];
  uint16_t n;
  assert(panio_http_req_query(&s->req, "who", name, sizeof name, &n));
  panio_json_writer_t w;
  panio_json_writer_init(&w, json, sizeof json);
  panio_json_write_object_begin(&w);
  panio_json_write_key(&w, "id");
  panio_json_write_string_n(&w, id.ptr, id.len);
  panio_json_write_key(&w, "who");
  panio_json_write_string_n(&w, name, n);
  panio_json_write_object_end(&w);
  assert(!w.overflow);
  response(s, 200, "application/json", json, w.len);
}

static void stream(session_t *s, phase_t next) {
  bool events = path(s, "/events");
  const char *type = events ? "text/event-stream" : "text/plain";
  size_t n = panio_http_write_status(s->tx, sizeof s->tx, 200, type, NULL, 0, true, false, NULL);
  assert(n);
  if (next != CLOSE) {
    send_bytes(s, n, next);
    return;
  }
  if (events) {
    char event[128];
    uint32_t retry = 250;
    size_t len = panio_http_sse_write(event, sizeof event, "tick", "7", &retry, "a\r\nb");
    n += panio_http_chunk_write(s->tx + n, sizeof s->tx - n, event, len);
  } else {
    n += panio_http_chunk_write(s->tx + n, sizeof s->tx - n, "first ", 6);
    n += panio_http_chunk_write(s->tx + n, sizeof s->tx - n, "second", 6);
  }
  n += panio_http_chunk_end(s->tx + n, sizeof s->tx - n);
  send_bytes(s, n, CLOSE);
}

static void upgrade(session_t *s) {
  size_t n = panio_ws_write_upgrade(s->tx, sizeof s->tx, &s->req);
  if (!n) {
    response(s, 400, "text/plain", "", 0);
    return;
  }
  panio_ws_init(&s->ws, s->message, sizeof s->message);
  s->pos = s->req.header_len + s->req.content_length;
  s->size = s->req.rx_len;
  send_bytes(s, n, WS_INPUT);
}

static void dispatch(session_t *s, uint16_t status) {
  const char *segments[] = {"hello", NULL};
  panio_http_slice_t id;
  char scratch[64];
  if (status != 200) {
    response(s, status, "text/plain", "", 0);
  } else if (s->req.method == PANIO_HTTP_SERVER_POST && path(s, "/echo")) {
    response(s, 200, "text/plain", s->req.body.ptr, s->req.body.len);
  } else if (panio_http_match_route(s->req.url, segments, 2, &id, 1, scratch, sizeof scratch)) {
    hello(s, id);
  } else if (path(s, "/events") || path(s, "/stream")) {
    stream(s, CLOSE);
  } else if (path(s, "/idle") || path(s, "/stall")) {
    stream(s, path(s, "/idle") ? IDLE_STREAM : FLOOD);
  } else if (path(s, "/ws")) {
    upgrade(s);
  } else if (path(s, "/stop")) {
    response(s, 200, "text/plain", "bye", 3);
    s->phase = STOP;
  } else {
    response(s, 404, "text/plain", "", 0);
  }
}

static void ws_input(session_t *s) {
  size_t used;
  panio_ws_result_t result = panio_ws_feed(&s->ws, s->rx + s->pos, s->size - s->pos, &used);
  s->pos += used;
  if (result == PANIO_WS_MORE) return;
  if (result == PANIO_WS_REPLY || result == PANIO_WS_CLOSED) {
    memcpy(s->tx, s->ws.reply, s->ws.reply_len);
    send_bytes(s, s->ws.reply_len, result == PANIO_WS_CLOSED ? CLOSE : WS_INPUT);
  } else {
    size_t n = panio_ws_encode((uint8_t *)s->tx, sizeof s->tx, result, s->ws.data, s->ws.len);
    send_bytes(s, n, WS_INPUT);
  }
}

static void flood(session_t *s) {
  static const char chunk[4096];
  send_bytes(s, panio_http_chunk_write(s->tx, sizeof s->tx, chunk, sizeof chunk), FLOOD);
}

static void close_session(session_t *s, uint8_t id) {
  if (path(s, "/stall")) {
    assert(s->send.err == PANIO_TCP_TIMEOUT);
    assert(panio_hal_tcp_is_open(id));
  }
  panio_hal_tcp_close(id);
  s->send = (panio_http_send_t){0};
  s->err = PANIO_TCP_OK;
  s->phase = LISTEN;
}

static panio_poll_t serve(void *frame, const panio_ctx_t *ctx) {
  session_t *s = frame;
  uint8_t id = ctx->task_id;
  while (panio_http_send_poll(&s->send, id, id)) {
    if (s->err != PANIO_TCP_OK || s->send.err != PANIO_TCP_OK) s->phase = CLOSE;
    switch (s->phase) {
      case LISTEN:
        panio_http_req_init(&s->req, s->rx, sizeof s->rx);
        s->phase = REQUEST;
        assert(panio_hal_tcp_accept_async(id, id, &s->err) == PANIO_OK);
        return PANIO_POLL_PENDING;
      case REQUEST: {
        uint16_t status = panio_http_req_poll(&s->req, id, 300, id);
        if (!status) return PANIO_POLL_PENDING;
        dispatch(s, status);
        break;
      }
      case IDLE_STREAM:
        if (panio_hal_tcp_is_open(id)) {
          panio_rt_sleep_ms(ctx->rt, id, 10);
          return PANIO_POLL_PENDING;
        }
        s->phase = CLOSE;
        break;
      case FLOOD: flood(s); break;
      case WS_INPUT:
        if (s->pos < s->size) {
          ws_input(s);
          break;
        }
        s->phase = WS_READ;
        assert(panio_hal_tcp_recv_async(id, s->rx, sizeof s->rx, PANIO_TCP_NO_TIMEOUT, &s->size, id,
                                        &s->err) == PANIO_OK);
        return PANIO_POLL_PENDING;
      case WS_READ:
        s->pos = 0;
        s->phase = WS_INPUT;
        break;
      case CLOSE: close_session(s, id); break;
      case STOP: panio_hal_tcp_stop(); exit(0);
    }
  }
  return PANIO_POLL_PENDING;
}

#if PANIO_CORES > 1
static void wake_main(void) {
  assert(panio_hal_core_id() == 1);
  panio_hal_core_notify(0);
}
#endif

int main(void) {
  static panio_rt_t rt;
  static session_t clients[SERVER_SLOTS];
  panio_hal_init();
  panio_rt_init(&rt);
#if PANIO_CORES > 1
  panio_hal_core1_launch(wake_main);
  posix_net_join();
  uint32_t state = panio_hal_irq_save();
  panio_hal_sleep_until_irq();
  panio_hal_irq_restore(state);
#endif
  assert(panio_hal_tcp_listen(0, SERVER_SLOTS) == PANIO_OK);
  for (uint8_t i = 0; i < SERVER_SLOTS; i++) assert(panio_rt_spawn(&rt, serve, &clients[i]) == i);
  printf("%u\n", (unsigned)panio_hal_tcp_port());
  fflush(stdout);
  panio_rt_run(&rt);
}
