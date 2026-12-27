/* @snippet panio_http_start */
static panio_poll_t panio_http_start(panio_http_server_t *server, panio_http_start_op_t *op,
                                     const panio_ctx_t *ctx) {
  const panio_http_app_t *app = server->app;
  op->result.ok = false;
  if (server->running) {
    op->result.error = PANIO_SYM_already_running;
  } else if (!panio_hal_wifi_is_connected() && !panio_hal_wifi_is_ap_active()) {
    op->result.error = PANIO_SYM_no_wifi;
  } else if (panio_hal_tcp_listen(app->port, app->conn_count) != PANIO_OK) {
    op->result.error = PANIO_SYM_bind_failed;
  } else {
    op->result.ok = true;
    server->running = true;
    for (uint8_t slot = 0; slot < app->conn_count; slot++) {
      panio_http_conn_t *conn = &app->conns[slot];
      if (conn->active) continue;
      conn->active = true;
      conn->slot = slot;
      conn->phase = 0;
      panio_rt_spawn(ctx->rt, app->poll, conn);
    }
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_http_stop */
/* Every connection ends by itself, after the handler that it runs. */
static void panio_http_stop(panio_http_server_t *server) {
  if (!server->running) return;
  server->running = false;
  panio_hal_tcp_stop();
}

/* @snippet panio_http_is_running */
static bool panio_http_is_running(const panio_http_server_t *server) { return server->running; }

/* @snippet panio_http_query */
static panio_http_slice_t panio_http_between(const char *begin, const char *end) {
  return (panio_http_slice_t){begin, (uint16_t)(end - begin)};
}

static bool panio_http_is_key(panio_http_slice_t key, const char *name) {
  if (key.len == 0) return name[0] == '\0';
  panio_http_req_t req = {.query = key};
  char value;
  uint16_t len;
  return panio_http_req_query(&req, name, &value, sizeof value, &len);
}

/* Finds the first name=value for the name, and the value in it as the client has sent it. */
static bool panio_http_find_query(panio_http_slice_t query, const char *name,
                                  panio_http_slice_t *pair, panio_http_slice_t *value) {
  const char *end = query.ptr + query.len;
  while (query.len > 0) {
    const char *next = memchr(query.ptr, '&', query.len);
    const char *stop = next == NULL ? end : next;
    const char *equals = memchr(query.ptr, '=', (size_t)(stop - query.ptr));
    const char *key_end = equals == NULL ? stop : equals;
    if (stop > query.ptr && panio_http_is_key(panio_http_between(query.ptr, key_end), name)) {
      *pair = panio_http_between(query.ptr, stop);
      *value = panio_http_between(equals == NULL ? stop : equals + 1, stop);
      return true;
    }
    query = panio_http_between(next == NULL ? end : next + 1, end);
  }
  return false;
}

static bool panio_http_is_plain(panio_http_slice_t value) {
  for (uint16_t i = 0; i < value.len; i++) {
    uint8_t byte = (uint8_t)value.ptr[i];
    if (byte == '%' || byte == '+' || byte >= 0x80) return false;
  }
  return true;
}

/* Precedes a decoded value in the scratch: its length, and where it is in the query. */
typedef struct {
  uint16_t at;
  uint16_t len;
} panio_http_decoded_t;

static bool panio_http_decoded(const panio_http_conn_t *conn, uint16_t at,
                               panio_http_slice_t *out) {
  panio_http_decoded_t entry;
  for (uint16_t pos = conn->query_pos; pos < conn->scratch_pos;
       pos = (uint16_t)(pos + sizeof entry + entry.len + 1)) {
    memcpy(&entry, conn->scratch + pos, sizeof entry);
    if (entry.at != at) continue;
    *out = (panio_http_slice_t){conn->scratch + pos + sizeof entry, entry.len};
    return true;
  }
  return false;
}

/* A value without escapes stays where it is; others are decoded once into the scratch, where they
 * last until the response is sent. */
static bool panio_http_query(panio_http_conn_t *conn, const char *name, panio_http_slice_t *out) {
  panio_http_slice_t pair;
  if (!panio_http_find_query(conn->req.query, name, &pair, out)) return false;
  if (panio_http_is_plain(*out)) return true;
  panio_http_decoded_t entry = {.at = (uint16_t)(out->ptr - conn->req.query.ptr)};
  if (panio_http_decoded(conn, entry.at, out)) return true;
  size_t room = sizeof conn->scratch - conn->scratch_pos;
  uint16_t cap = room > sizeof entry ? (uint16_t)(room - sizeof entry) : 0;
  char *slot = conn->scratch + conn->scratch_pos;
  panio_http_req_t req = {.query = pair};
  if (!panio_http_req_query(&req, name, slot + sizeof entry, cap, &entry.len)) {
    if (cap <= out->len) conn->cut = true;
    return false;
  }
  memcpy(slot, &entry, sizeof entry);
  *out = (panio_http_slice_t){slot + sizeof entry, entry.len};
  conn->scratch_pos = (uint16_t)(conn->scratch_pos + sizeof entry + entry.len + 1);
  return true;
}

/* @snippet panio_http_answer */
/* Answers without a body. */
static void panio_http_answer(panio_http_conn_t *conn, uint16_t status, const char *headers) {
  conn->status = status;
  conn->headers = headers;
  conn->content_type = NULL;
  conn->etag = NULL;
  conn->body = NULL;
  conn->body_len = 0;
  conn->is_gzip = false;
}

/* @snippet panio_http_end_header */
/* A control character in a value would end its line. */
static void panio_http_end_header(panio_http_conn_t *conn, panio_text_t *text, uint16_t start) {
  for (uint16_t i = start; i < text->len; i++) {
    uint8_t byte = (uint8_t)text->chars[i];
    if ((byte < 0x20 && byte != '\t') || byte == 0x7F) conn->cut = true;
  }
  panio_text_char(text, '\r');
  panio_text_char(text, '\n');
}

/* @snippet panio_http_serve */
enum {
  PANIO_HTTP_IDLE,
  PANIO_HTTP_ACCEPT,
  PANIO_HTTP_REQUEST,
  PANIO_HTTP_RUN,
  PANIO_HTTP_HEAD,
  PANIO_HTTP_BODY,
  PANIO_HTTP_DRAIN,
  PANIO_HTTP_DRAINED,
  PANIO_HTTP_CLOSE
};

#define PANIO_HTTP_REQUEST_MS 5000
#define PANIO_HTTP_RETRY_MS 100
#define PANIO_HTTP_DRAIN_MS 100
#define PANIO_HTTP_DRAINS 16

static bool panio_http_has_etag(const panio_http_conn_t *conn, const char *etag) {
  panio_http_slice_t list;
  if (!panio_http_req_header(&conn->req, "If-None-Match", &list.ptr, &list.len)) return false;
  size_t size = strlen(etag);
  const char *end = list.ptr + list.len;
  for (const char *at = list.ptr; at < end;) {
    const char *comma = memchr(at, ',', (size_t)(end - at));
    const char *stop = comma == NULL ? end : comma;
    const char *next = stop + 1;
    while (at < stop && (*at == ' ' || *at == '\t')) at++;
    while (stop > at && (stop[-1] == ' ' || stop[-1] == '\t')) stop--;
    if (stop - at == 1 && *at == '*') return true;
    if (stop - at > 2 && at[0] == 'W' && at[1] == '/') at += 2;
    if ((size_t)(stop - at) == size && memcmp(at, etag, size) == 0) return true;
    if (comma == NULL) return false;
    at = next;
  }
  return false;
}

static bool panio_http_is_asset(const panio_http_conn_t *conn, const panio_http_asset_t *asset) {
  panio_http_slice_t path = conn->req.path;
  if (asset->is_directory && path.len > 1 && path.ptr[path.len - 1] == '/') path.len--;
  return panio_http_match_route(path, asset->segments, asset->segment_count, NULL, 0, NULL, 0);
}

static void panio_http_send_asset(panio_http_conn_t *conn, const panio_http_asset_t *asset) {
  if (conn->req.method != PANIO_HTTP_SERVER_GET && conn->req.method != PANIO_HTTP_SERVER_HEAD) {
    panio_http_answer(conn, 405, "Allow: GET, HEAD\r\n");
  } else if (panio_http_has_etag(conn, asset->etag)) {
    panio_http_answer(conn, 304, NULL);
    conn->etag = asset->etag;
  } else {
    panio_http_answer(conn, 200, NULL);
    conn->content_type = asset->content_type;
    conn->etag = asset->etag;
    conn->body = asset->data;
    conn->body_len = asset->len;
    conn->is_gzip = asset->is_gzip;
    conn->send_flags = PANIO_TCP_SEND_STATIC;
  }
}

/* Whether the route has a handler for the method; if not, the answer says why. */
static bool panio_http_select(panio_http_conn_t *conn, const panio_http_route_t *route) {
  panio_http_server_method_t method = conn->req.method;
  conn->handler = route->handlers[method];
  if (conn->handler == 0 && method == PANIO_HTTP_SERVER_HEAD) {
    conn->handler = route->handlers[PANIO_HTTP_SERVER_GET];
  }
  if (conn->handler != 0) return true;
  if (route->is_socket && method == PANIO_HTTP_SERVER_GET) {
    panio_http_answer(conn, 426, "Upgrade: websocket\r\n");
  } else {
    panio_http_answer(conn, 405, route->allow);
  }
  return false;
}

static bool panio_http_matches(panio_http_conn_t *conn, const panio_http_route_t *route) {
#ifdef PANIO_HTTP_PARAMS
  panio_http_slice_t *params = conn->params;
  uint16_t param_cap = PANIO_HTTP_PARAMS;
#else
  panio_http_slice_t *params = NULL;
  uint16_t param_cap = 0;
#endif
  if (!panio_http_match_route(conn->req.path, route->segments, route->segment_count, params,
                              param_cap, conn->scratch, sizeof conn->scratch)) {
    return false;
  }
  conn->scratch_pos = 0;
  for (uint8_t i = 0; i < route->param_count; i++) {
    conn->scratch_pos = (uint16_t)(conn->scratch_pos + params[i].len);
  }
  conn->query_pos = conn->scratch_pos;
  return true;
}

/* Returns the next phase. */
static uint8_t panio_http_dispatch(const panio_http_app_t *app, panio_http_conn_t *conn) {
  for (uint16_t i = 0; i < app->route_count; i++) {
    if (!panio_http_matches(conn, &app->routes[i])) continue;
    return panio_http_select(conn, &app->routes[i]) ? PANIO_HTTP_RUN : PANIO_HTTP_HEAD;
  }
  for (uint16_t i = 0; i < app->asset_count; i++) {
    if (!panio_http_is_asset(conn, &app->assets[i])) continue;
    panio_http_send_asset(conn, &app->assets[i]);
    return PANIO_HTTP_HEAD;
  }
  panio_http_answer(conn, 404, NULL);
  return PANIO_HTTP_HEAD;
}

/* Prepares the answer for what the client has sent, or waits for the rest. */
static bool panio_http_receive(const panio_http_app_t *app, panio_http_conn_t *conn,
                               const panio_ctx_t *ctx) {
  uint16_t status =
      panio_http_req_poll(&conn->req, conn->slot, PANIO_HTTP_REQUEST_MS, ctx->task_id);
  if (status == 0) return false;
  conn->drains = 0;
  conn->is_started = false;
  conn->cut = false;
  conn->send_flags = PANIO_TCP_SEND_COPY;
  if (status == 200) {
    conn->phase = panio_http_dispatch(app, conn);
    return true;
  }
  /* Browsers open connections that they never use. */
  bool is_gone = conn->req.err == PANIO_TCP_CLOSED || conn->req.rx_len == 0;
  panio_http_answer(conn, status, NULL);
  conn->drains = PANIO_HTTP_DRAINS;
  conn->phase = is_gone ? PANIO_HTTP_CLOSE : PANIO_HTTP_HEAD;
  return true;
}

/* The request is not needed any more, so its buffer holds the head. */
static void panio_http_begin_head(panio_http_conn_t *conn) {
  char *head = (char *)conn->rx_buf;
  size_t len = 0;
  if (!conn->cut && conn->status >= 200) {
    len = panio_http_write_status(head, conn->req.rx_cap, conn->status, conn->content_type,
                                  conn->headers, conn->body_len, false, conn->is_gzip, conn->etag);
  }
  if (len == 0) {
    panio_http_answer(conn, 500, NULL);
    len = panio_http_write_status(head, conn->req.rx_cap, 500, NULL, NULL, 0, false, false, NULL);
  }
  if (conn->req.method == PANIO_HTTP_SERVER_HEAD || conn->status == 204 || conn->status == 304) {
    conn->body_len = 0;
  }
  uint8_t flags = conn->body_len > 0 ? PANIO_TCP_SEND_COPY | PANIO_TCP_SEND_MORE : 0;
  conn->send = (panio_http_send_t){.data = conn->rx_buf, .remaining = len, .flags = flags};
}

static void panio_http_begin_body(panio_http_conn_t *conn) {
  conn->send = (panio_http_send_t){
      .data = conn->body, .remaining = conn->body_len, .flags = conn->send_flags};
}

/* Closing with unread data would reset the connection before the client reads the answer. */
static bool panio_http_drain(panio_http_conn_t *conn, const panio_ctx_t *ctx) {
  if (conn->drains == 0) return false;
  conn->drains--;
  return panio_hal_tcp_recv_async(conn->slot, conn->rx_buf, conn->req.rx_cap, PANIO_HTTP_DRAIN_MS,
                                  &conn->drained, ctx->task_id, &conn->err) == PANIO_OK;
}

/* Sends what is left; the next phase is phase, or the end if the client is gone. */
static bool panio_http_sends(panio_http_conn_t *conn, const panio_ctx_t *ctx, uint8_t phase) {
  if (!panio_http_send_poll(&conn->send, conn->slot, ctx->task_id)) return true;
  conn->phase = conn->send.err == PANIO_TCP_OK ? phase : PANIO_HTTP_CLOSE;
  return false;
}

static void panio_http_accept(panio_http_conn_t *conn, const panio_ctx_t *ctx) {
  conn->phase = PANIO_HTTP_ACCEPT;
  if (panio_hal_tcp_accept_async(conn->slot, ctx->task_id, &conn->err) == PANIO_OK) return;
  conn->phase = PANIO_HTTP_IDLE;
  panio_rt_sleep_ms(ctx->rt, ctx->task_id, PANIO_HTTP_RETRY_MS);
}

static panio_poll_t panio_http_serve(const panio_http_server_t *server, panio_http_conn_t *conn,
                                     const panio_ctx_t *ctx) {
  for (;;) {
    switch (conn->phase) {
      case PANIO_HTTP_IDLE:
        if (!server->running) {
          conn->active = false;
          return PANIO_POLL_READY;
        }
        panio_http_accept(conn, ctx);
        return PANIO_POLL_PENDING;
      case PANIO_HTTP_ACCEPT:
        if (conn->err != PANIO_TCP_OK) {
          conn->phase = PANIO_HTTP_CLOSE;
          break;
        }
        panio_http_req_init(&conn->req, conn->rx_buf, server->app->rx_cap);
        conn->phase = PANIO_HTTP_REQUEST;
        break;
      case PANIO_HTTP_REQUEST:
        if (!panio_http_receive(server->app, conn, ctx)) return PANIO_POLL_PENDING;
        if (conn->phase == PANIO_HTTP_HEAD) panio_http_begin_head(conn);
        break;
      case PANIO_HTTP_RUN:
        if (server->app->run(conn, ctx) == PANIO_POLL_PENDING) return PANIO_POLL_PENDING;
        conn->phase = PANIO_HTTP_HEAD;
        panio_http_begin_head(conn);
        break;
      case PANIO_HTTP_HEAD:
        if (panio_http_sends(conn, ctx, PANIO_HTTP_BODY)) return PANIO_POLL_PENDING;
        panio_http_begin_body(conn);
        break;
      case PANIO_HTTP_BODY:
        if (panio_http_sends(conn, ctx, PANIO_HTTP_DRAIN)) return PANIO_POLL_PENDING;
        break;
      case PANIO_HTTP_DRAIN:
        conn->phase = PANIO_HTTP_DRAINED;
        if (panio_http_drain(conn, ctx)) return PANIO_POLL_PENDING;
        conn->phase = PANIO_HTTP_CLOSE;
        break;
      case PANIO_HTTP_DRAINED:
        conn->phase = conn->err == PANIO_TCP_OK ? PANIO_HTTP_DRAIN : PANIO_HTTP_CLOSE;
        break;
      default:
        panio_hal_tcp_close(conn->slot);
        conn->phase = PANIO_HTTP_IDLE;
        break;
    }
  }
}
