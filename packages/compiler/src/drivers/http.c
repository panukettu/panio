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
  conn->is_chunked = false;
}

/* @snippet panio_http_is_open */
static bool panio_http_is_open(const panio_http_conn_t *conn) {
  return !conn->send_failed && panio_hal_tcp_is_open(conn->slot);
}

/* @snippet panio_http_is_sending */
/* Whether the task has to wait for the piece in the buffer. */
static bool panio_http_is_sending(panio_http_conn_t *conn, const panio_ctx_t *ctx) {
  if (!panio_http_send_poll(&conn->send, conn->slot, ctx->task_id)) return true;
  if (conn->send.err != PANIO_TCP_OK) conn->send_failed = true;
  return false;
}

/* @snippet panio_http_send_piece */
static void panio_http_send_piece(panio_http_conn_t *conn, size_t len) {
  conn->send = (panio_http_send_t){.data = (const uint8_t *)conn->tx_buf, .remaining = len};
}

/* @snippet panio_http_is_full */
/* One connection is always left for requests that end. */
static bool panio_http_is_full(const panio_http_server_t *server) {
  uint8_t count = server->app->conn_count;
  return count > 1 && server->live_streams >= count - 1;
}

/* @snippet panio_http_room */
/* What the HAL can receive at once into a buffer with this much room. */
static uint16_t panio_http_room(size_t size) {
  return size > UINT16_MAX ? UINT16_MAX : (uint16_t)size;
}

/* @snippet panio_http_drain */
#define PANIO_HTTP_DRAIN_MS 100
#define PANIO_HTTP_DRAINS 16

/* Closing with unread data would reset the connection before the client reads the answer. */
static bool panio_http_drain(panio_http_conn_t *conn, const panio_ctx_t *ctx) {
  if (conn->drains == 0) return false;
  conn->drains--;
  return panio_hal_tcp_recv_async(conn->slot, (uint8_t *)conn->tx_buf,
                                  panio_http_room(sizeof conn->tx_buf), PANIO_HTTP_DRAIN_MS,
                                  &conn->drained, ctx->task_id, &conn->err) == PANIO_OK;
}

/* @snippet panio_http_stream_begin */
/* Sends the head and returns true if the function of the response has to run. The request stays in
 * its buffer for that function. */
static bool panio_http_stream_begin(panio_http_server_t *server, panio_http_conn_t *conn) {
  bool has_body = conn->status >= 200 && conn->status != 204 && conn->status != 304;
  conn->is_chunked = true;
  if (conn->cut || !has_body || conn->req.method == PANIO_HTTP_SERVER_HEAD) return false;
  if (panio_http_is_full(server)) {
    panio_http_answer(conn, 503, NULL);
    return false;
  }
  size_t len = panio_http_write_status(conn->tx_buf, sizeof conn->tx_buf, conn->status,
                                       conn->content_type, conn->headers, 0, true, false, NULL);
  if (len == 0) {
    conn->cut = true;
    return false;
  }
  server->live_streams++;
  conn->is_live = true;
  conn->send_failed = false;
  panio_http_send_piece(conn, len);
  return true;
}

/* @snippet panio_http_stream_end */
static void panio_http_stream_end(panio_http_conn_t *conn) {
  bool is_open = panio_http_is_open(conn);
  panio_http_send_piece(
      conn, is_open ? panio_http_chunk_end(conn->tx_buf, sizeof conn->tx_buf) : 0);
}

/* @snippet panio_http_write_begin */
/* Sends the text, which is in the buffer already, or says why not. */
static void panio_http_write_begin(panio_http_conn_t *conn, panio_http_write_op_t *op,
                                   const panio_text_t *text) {
  size_t len = 0;
  if (op->is_split) {
    op->result.error = PANIO_SYM_io_error;
  } else if (text->cut) {
    op->result.error = PANIO_SYM_buffer_overflow;
  } else if (!panio_http_is_open(conn)) {
    op->result.error = PANIO_SYM_closed;
  } else {
    op->result.ok = true;
    len = panio_http_chunk_write(conn->tx_buf, sizeof conn->tx_buf, conn->tx_buf, text->len);
  }
  op->is_idle = len == 0;
  panio_http_send_piece(conn, len);
}

/* @snippet panio_http_write */
/* A write that sends nothing waits a moment, so that no loop can keep the core from idling. */
static panio_poll_t panio_http_write(panio_http_conn_t *conn, panio_http_write_op_t *op,
                                     const panio_ctx_t *ctx) {
  if (op->is_idle) {
    op->is_idle = false;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  if (panio_http_is_sending(conn, ctx)) return PANIO_POLL_PENDING;
  if (conn->send.err == PANIO_TCP_OK) return PANIO_POLL_READY;
  op->result.ok = false;
  if (conn->send.err == PANIO_TCP_CLOSED) {
    op->result.error = PANIO_SYM_closed;
  } else if (conn->send.err == PANIO_TCP_TIMEOUT) {
    op->result.error = PANIO_SYM_timeout;
  } else {
    op->result.error = PANIO_SYM_io_error;
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_http_sse_field */
/* A line break in a value would begin another field, also one that was cut off. */
static void panio_http_sse_field(panio_http_write_op_t *op, panio_text_t *text, uint16_t start) {
  if (text->cut_break) op->is_split = true;
  for (uint16_t i = start; i < text->len; i++) {
    if (text->chars[i] == '\r' || text->chars[i] == '\n') op->is_split = true;
  }
  panio_text_char(text, '\n');
  text->cut_break = false;
}

/* @snippet panio_http_sse_data */
/* Puts every line of the data into a field of its own. The text grows in place, from its end. */
static void panio_http_sse_data(panio_text_t *text, uint16_t start) {
  static const char next[] = "\ndata: ";
  const size_t size = sizeof next - 1;
  const char *from = text->chars + text->len;
  size_t len = text->len;
  for (uint16_t i = start; i < text->len; i++) {
    bool is_pair = i > start && text->chars[i - 1] == '\r' && text->chars[i] == '\n';
    bool is_break = text->chars[i] == '\r' || text->chars[i] == '\n';
    if (is_pair) {
      len--;
    } else if (is_break) {
      len += size - 1;
    }
  }
  if (text->cut || len >= text->cap) {
    text->cut = true;
    return;
  }
  text->len = (uint16_t)len;
  for (char *to = text->chars + len; to > from;) {
    char symbol = *--from;
    if (symbol != '\r' && symbol != '\n') {
      *--to = symbol;
      continue;
    }
    if (symbol == '\n' && from > text->chars + start && from[-1] == '\r') from--;
    to -= size;
    memcpy(to, next, size);
  }
  panio_text_char(text, '\n');
  panio_text_char(text, '\n');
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

/* @snippet panio_http_json_slice */
static void panio_http_json_slice(panio_json_writer_t *w, panio_http_slice_t text) {
  panio_json_write_string_n(w, text.ptr, text.len);
}

/* @snippet panio_http_json_begin */
/* Begins a text that is formatted in the room behind the JSON. */
static void panio_http_json_begin(panio_text_t *text, const panio_json_writer_t *w) {
  uint16_t used = w->overflow ? w->cap : (uint16_t)(w->len + 1);
  panio_text_begin(text, w->buf + used, (uint16_t)(w->cap - used));
}

/* @snippet panio_http_json_end */
/* Writes the text as a string, from the end of the same buffer. Every byte takes one or more bytes in
 * JSON, so a string that fits never overtakes what is left to read; any other one overflows. */
static void panio_http_json_end(panio_json_writer_t *w, const panio_text_t *text) {
  if (text->cut) w->overflow = true;
  if (w->overflow) return;
  char *tail = w->buf + w->cap - text->len;
  memmove(tail, text->chars, text->len);
  panio_json_write_string_n(w, tail, text->len);
}

/* @snippet panio_http_json_chars */
/* Unescapes a string into the free part of the scratch, where the next one replaces it. */
static const char *panio_http_json_chars(panio_http_conn_t *conn, panio_json_scanner_t *s) {
  char *chars = conn->scratch + conn->scratch_pos;
  size_t room = sizeof conn->scratch - conn->scratch_pos;
  return panio_json_string(s, chars, (uint16_t)room) ? chars : NULL;
}

/* @snippet panio_http_json_string */
/* The string lasts until the response is sent. Decoded queries are only looked up behind it. */
static panio_http_slice_t panio_http_json_string(panio_http_conn_t *conn,
                                                 panio_json_scanner_t *s) {
  const char *chars = panio_http_json_chars(conn, s);
  if (chars == NULL) return (panio_http_slice_t){0};
  conn->scratch_pos = (uint16_t)(conn->scratch_pos + s->string_len + 1);
  conn->query_pos = conn->scratch_pos;
  return (panio_http_slice_t){chars, s->string_len};
}

/* @snippet panio_http_json_text */
/* Keeps a copy of a string on the heap, where a NUL would end it. */
static void panio_http_json_text(panio_http_conn_t *conn, panio_json_scanner_t *s,
                                 panio_string_t *out) {
  const char *chars = panio_http_json_chars(conn, s);
  if (chars == NULL) return;
  panio_string_t copy;
  if (memchr(chars, '\0', s->string_len) != NULL) {
    s->err = PANIO_JSON_INVALID_JSON;
  } else if (panio_string_try_copy(chars, s->string_len, &copy)) {
    panio_string_move(out, copy);
  } else {
    s->err = PANIO_JSON_BUFFER_OVERFLOW;
  }
}

/* @snippet panio_http_json_literal */
/* A string that does not fit is longer than all those that the type allows. */
static bool panio_http_json_literal(panio_json_scanner_t *s, char *out, uint16_t cap) {
  if (panio_json_string(s, out, cap)) return true;
  if (s->err == PANIO_JSON_BUFFER_OVERFLOW) s->err = PANIO_JSON_TYPE_MISMATCH;
  return false;
}

/* @snippet panio_http_json_int */
static int32_t panio_http_json_int(panio_json_scanner_t *s, int32_t min, int32_t max) {
  int32_t number = 0;
  if (panio_json_i32(s, &number) && (number < min || number > max)) {
    s->err = PANIO_JSON_TYPE_MISMATCH;
  }
  return number;
}

/* @snippet panio_http_json_missing */
static void panio_http_json_missing(panio_json_scanner_t *s) {
  if (s->err == PANIO_JSON_OK) s->err = PANIO_JSON_MISSING_FIELD;
}

/* @snippet panio_http_json_error */
static uint8_t panio_http_json_error(panio_json_err_t err) {
  switch (err) {
    case PANIO_JSON_TYPE_MISMATCH:
      return PANIO_SYM_type_mismatch;
    case PANIO_JSON_MISSING_FIELD:
      return PANIO_SYM_missing_field;
    case PANIO_JSON_BUFFER_OVERFLOW:
      return PANIO_SYM_buffer_overflow;
    default:
      return PANIO_SYM_invalid_json;
  }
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

#ifdef PANIO_HTTP_SOCKETS
static bool panio_http_is_upgrade(const panio_http_req_t *req) {
  panio_http_slice_t protocols;
  return req->method == PANIO_HTTP_SERVER_GET && req->connection_upgrade &&
         panio_http_req_header(req, "Upgrade", &protocols.ptr, &protocols.len) &&
         panio_http_header_has_token(protocols, "websocket");
}
#endif

/* Whether the route has a handler for the method; if not, the answer says why. */
static bool panio_http_select(panio_http_conn_t *conn, const panio_http_route_t *route) {
  panio_http_server_method_t method = conn->req.method;
#ifdef PANIO_HTTP_SOCKETS
  if (route->socket != 0 && panio_http_is_upgrade(&conn->req)) {
    conn->handler = route->socket;
    return true;
  }
#endif
  conn->handler = route->handlers[method];
  if (conn->handler == 0 && method == PANIO_HTTP_SERVER_HEAD) {
    conn->handler = route->handlers[PANIO_HTTP_SERVER_GET];
  }
  if (conn->handler != 0) return true;
  if (route->socket != 0 && method == PANIO_HTTP_SERVER_GET) {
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
                                  conn->headers, conn->body_len, conn->is_chunked, conn->is_gzip,
                                  conn->etag);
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

static panio_poll_t panio_http_serve(panio_http_server_t *server, panio_http_conn_t *conn,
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
        conn->phase = conn->is_live ? PANIO_HTTP_BODY : PANIO_HTTP_HEAD;
        if (!conn->is_live) panio_http_begin_head(conn);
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
        if (conn->is_live) server->live_streams--;
        conn->is_live = false;
        conn->phase = PANIO_HTTP_IDLE;
        break;
    }
  }
}
