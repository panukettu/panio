/* @snippet panio_http_ws_begin */
/* Accepts the client and returns true, or prepares the answer that says why not. What the client
 * has sent behind its request stays in the buffer. */
static bool panio_http_ws_begin(panio_http_server_t *server, panio_http_conn_t *conn) {
  if (panio_http_is_full(server)) {
    panio_http_answer(conn, 503, NULL);
    return false;
  }
  size_t len = panio_ws_write_upgrade(conn->tx_buf, sizeof conn->tx_buf, &conn->req);
  if (len == 0) {
    panio_http_answer(conn, 400, NULL);
    return false;
  }
  conn->ws_pos = (uint16_t)(conn->req.header_len + conn->req.content_length);
  conn->ws_size = conn->req.rx_len;
  conn->ws_delivered = false;
  panio_ws_init(&conn->ws, conn->rx_buf, server->app->rx_cap);
  server->live_streams++;
  conn->is_live = true;
  conn->send_failed = false;
  panio_http_send_piece(conn, len);
  return true;
}

/* @snippet panio_http_ws_end */
/* Says goodbye to a client that is still there. */
static void panio_http_ws_end(panio_http_conn_t *conn) {
  size_t len = 0;
  if (panio_http_is_open(conn)) {
    len = panio_ws_encode((uint8_t *)conn->tx_buf, sizeof conn->tx_buf, PANIO_WS_CLOSE,
                          "\x03\xe8", 2);
  }
  panio_http_send_piece(conn, len);
  conn->drains = len > 0 ? PANIO_HTTP_DRAINS : 0;
  conn->err = PANIO_TCP_OK;
}

/* @snippet panio_http_ws_leaves */
/* Closes the connection after what is left to send. Returns whether the task has to wait. */
static bool panio_http_ws_leaves(panio_http_conn_t *conn, const panio_ctx_t *ctx) {
  if (panio_http_is_sending(conn, ctx)) return true;
  if (!conn->send_failed && conn->err == PANIO_TCP_OK && panio_http_drain(conn, ctx)) return true;
  panio_hal_tcp_close(conn->slot);
  conn->drains = 0;
  conn->ws_pos = conn->ws_size;
  return false;
}

/* @snippet panio_http_ws_receive_begin */
/* The program is done with the last message once it asks for the next one. */
static void panio_http_ws_receive_begin(panio_http_conn_t *conn, panio_http_ws_receive_op_t *op,
                                        uint32_t timeout_ms) {
  *op = (panio_http_ws_receive_op_t){.has_deadline = timeout_ms != PANIO_TCP_NO_TIMEOUT};
  op->deadline_ms = panio_hal_now_ms() + timeout_ms;
  op->result.error = PANIO_SYM_closed;
  if (conn->ws_delivered) {
    conn->ws_size = (uint16_t)(conn->ws_size - conn->ws_pos);
    memmove(conn->rx_buf, conn->rx_buf + conn->ws_pos, conn->ws_size);
    conn->ws_pos = 0;
    conn->ws.len = 0;
    conn->ws_delivered = false;
  }
  op->is_idle = conn->ws_pos == conn->ws_size && !panio_http_is_open(conn);
}

/* @snippet panio_http_ws_reply */
enum {
  PANIO_HTTP_WS_FEED,
  PANIO_HTTP_WS_READ,
  PANIO_HTTP_WS_ARRIVED,
  PANIO_HTTP_WS_REPLY,
  PANIO_HTTP_WS_LEAVE,
  PANIO_HTTP_WS_DONE
};

/* Whether the client has said goodbye as it should, and so sends nothing else. */
static bool panio_http_ws_has_left(const panio_http_conn_t *conn) {
  const uint8_t *reply = conn->ws.reply;
  bool is_error = conn->ws.reply_len == 4 && reply[2] == 0x03 &&
                  (reply[3] == 0xEA || reply[3] == 0xEF); /* 1002 or 1007 */
  bool is_close = (conn->ws.header[0] & 0x0F) == PANIO_WS_CLOSE;
  return is_close && !is_error && conn->ws_pos == conn->ws_size;
}

/* Prepares the answer to a ping or to the end, and returns the next step. */
static uint8_t panio_http_ws_reply(panio_http_conn_t *conn, panio_ws_result_t found) {
  conn->send = (panio_http_send_t){.data = conn->ws.reply, .remaining = conn->ws.reply_len};
  if (found == PANIO_WS_REPLY) return PANIO_HTTP_WS_REPLY;
  conn->drains = panio_http_ws_has_left(conn) ? 0 : PANIO_HTTP_DRAINS;
  conn->err = PANIO_TCP_OK;
  return PANIO_HTTP_WS_LEAVE;
}

/* @snippet panio_http_ws_receive */
/* Decodes what has arrived, and returns the next step. */
static uint8_t panio_http_ws_feed(panio_http_conn_t *conn, panio_http_ws_receive_op_t *op) {
  size_t used;
  panio_ws_result_t found = panio_ws_feed(&conn->ws, conn->rx_buf + conn->ws_pos,
                                          (size_t)(conn->ws_size - conn->ws_pos), &used);
  conn->ws_pos = (uint16_t)(conn->ws_pos + used);
  if (found == PANIO_WS_MORE) return PANIO_HTTP_WS_READ;
  if (found == PANIO_WS_TEXT || found == PANIO_WS_BINARY) {
    conn->ws_delivered = true;
    op->is_text = found == PANIO_WS_TEXT;
    op->result.ok = true;
    return PANIO_HTTP_WS_DONE;
  }
  return panio_http_ws_reply(conn, found);
}

/* Everything is decoded, so new bytes go right behind the part of the message that is there. Any
 * number of pings must not keep a program waiting past its deadline. */
static uint8_t panio_http_ws_read(panio_http_conn_t *conn, panio_http_ws_receive_op_t *op,
                                  const panio_ctx_t *ctx) {
  int32_t left = (int32_t)(op->deadline_ms - panio_hal_now_ms());
  if (conn->send_failed) return PANIO_HTTP_WS_LEAVE;
  if (op->has_deadline && op->has_read && left <= 0) {
    op->result.error = PANIO_SYM_timeout;
    return PANIO_HTTP_WS_DONE;
  }
  uint32_t timeout_ms = PANIO_TCP_NO_TIMEOUT;
  if (op->has_deadline) timeout_ms = left > 0 ? (uint32_t)left : 0;
  op->has_read = true;
  conn->ws_pos = conn->ws_size = (uint16_t)conn->ws.len;
  uint16_t cap = panio_http_room(sizeof conn->rx_buf - conn->ws_size);
  panio_err_t err = panio_hal_tcp_recv_async(conn->slot, conn->rx_buf + conn->ws_size, cap,
                                             timeout_ms, &conn->drained, ctx->task_id, &conn->err);
  return err == PANIO_OK ? PANIO_HTTP_WS_ARRIVED : PANIO_HTTP_WS_LEAVE;
}

static uint8_t panio_http_ws_arrived(panio_http_conn_t *conn, panio_http_ws_receive_op_t *op) {
  if (conn->err == PANIO_TCP_OK) {
    conn->ws_size = (uint16_t)(conn->ws_size + conn->drained);
    return PANIO_HTTP_WS_FEED;
  }
  if (conn->err != PANIO_TCP_TIMEOUT) return PANIO_HTTP_WS_LEAVE;
  op->result.error = PANIO_SYM_timeout;
  return PANIO_HTTP_WS_DONE;
}

/* Asking again after the end waits a moment, so that no loop can keep the core from idling. */
static panio_poll_t panio_http_ws_receive(panio_http_conn_t *conn, panio_http_ws_receive_op_t *op,
                                          const panio_ctx_t *ctx) {
  if (op->is_idle) {
    op->is_idle = false;
    op->step = PANIO_HTTP_WS_LEAVE;
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  for (;;) {
    switch (op->step) {
      case PANIO_HTTP_WS_FEED:
        op->step = panio_http_ws_feed(conn, op);
        break;
      case PANIO_HTTP_WS_READ:
        op->step = panio_http_ws_read(conn, op, ctx);
        if (op->step == PANIO_HTTP_WS_ARRIVED) return PANIO_POLL_PENDING;
        break;
      case PANIO_HTTP_WS_ARRIVED:
        op->step = panio_http_ws_arrived(conn, op);
        break;
      case PANIO_HTTP_WS_REPLY:
        if (panio_http_is_sending(conn, ctx)) return PANIO_POLL_PENDING;
        op->step = PANIO_HTTP_WS_FEED;
        break;
      case PANIO_HTTP_WS_LEAVE:
        if (panio_http_ws_leaves(conn, ctx)) return PANIO_POLL_PENDING;
        return PANIO_POLL_READY;
      default:
        return PANIO_POLL_READY;
    }
  }
}

/* @snippet panio_http_ws_borrow */
/* Points at the message, which stays in the buffer until the program asks for the next one. */
static void panio_http_ws_borrow(panio_http_conn_t *conn, panio_http_ws_receive_op_t *op) {
  if (!op->result.ok) return;
  uint16_t len = (uint16_t)conn->ws.len;
  if (op->is_text) {
    op->result.value.tag = PANIO_SYM_text;
    op->result.value.as.is_text.data = (panio_http_slice_t){(const char *)conn->ws.data, len};
    return;
  }
  conn->ws_bin_hdr = (panio_array_u8_t){conn->ws.data, len, len, 0, PANIO_ARR_UNWATCHED};
  op->result.value.tag = PANIO_SYM_binary;
  op->result.value.as.is_binary.data = &conn->ws_bin_hdr;
}

/* @snippet panio_http_ws_copy */
static panio_array_u8_t *panio_http_ws_bytes(const uint8_t *bytes, uint16_t len) {
  panio_array_u8_t *array = panio_heap_try_alloc(sizeof *array);
  if (array == NULL) return NULL;
  *array = (panio_array_u8_t){NULL, len, len, PANIO_ARR_HEAP, PANIO_ARR_UNWATCHED};
  if (len == 0) return array;
  array->data = panio_heap_try_alloc(len);
  if (array->data == NULL) {
    panio_heap_free(array);
    return NULL;
  }
  memcpy(array->data, bytes, len);
  return array;
}

/* Keeps a copy of the message on the heap, where a NUL would end a text. */
static void panio_http_ws_copy(const panio_http_conn_t *conn, panio_http_ws_receive_op_t *op) {
  if (!op->result.ok) return;
  uint16_t len = (uint16_t)conn->ws.len;
  const char *chars = (const char *)conn->ws.data;
  op->result.error = PANIO_SYM_buffer_overflow;
  if (!op->is_text) {
    op->result.value.tag = PANIO_SYM_binary;
    op->result.value.as.is_binary.data = panio_http_ws_bytes(conn->ws.data, len);
    op->result.ok = op->result.value.as.is_binary.data != NULL;
    return;
  }
  op->result.value.tag = PANIO_SYM_text;
  if (len > 0 && memchr(chars, '\0', len) != NULL) {
    op->result.ok = false;
    op->result.error = PANIO_SYM_io_error;
  } else {
    op->result.ok = panio_string_try_copy(chars, len, &op->result.value.as.is_text.data);
  }
}

/* @snippet panio_http_ws_send */
/* Asks for what has arrived, without waiting for more. The program can still use the message at the
 * start of the buffer, so everything else goes behind it. */
static bool panio_http_ws_look(panio_http_conn_t *conn, const panio_ctx_t *ctx) {
  uint16_t left = (uint16_t)(conn->ws_size - conn->ws_pos);
  memmove(conn->rx_buf + conn->ws.len, conn->rx_buf + conn->ws_pos, left);
  conn->ws_pos = (uint16_t)conn->ws.len;
  conn->ws_size = (uint16_t)(conn->ws_pos + left);
  conn->drained = 0;
  uint16_t cap = panio_http_room(sizeof conn->rx_buf - conn->ws_size);
  return cap > 0 && panio_hal_tcp_recv_async(conn->slot, conn->rx_buf + conn->ws_size, cap, 0,
                                             &conn->drained, ctx->task_id,
                                             &conn->err) == PANIO_OK;
}

/* The size of the ping, pong or close that comes next, or 0 if that is something else or has not
 * arrived as a whole. */
static uint16_t panio_http_ws_control(const panio_http_conn_t *conn) {
  const uint8_t *next = conn->rx_buf + conn->ws_pos;
  uint16_t left = (uint16_t)(conn->ws_size - conn->ws_pos);
  if (conn->ws.used > 0 || left < 2 || (next[0] & 0x08) == 0) return 0;
  uint16_t size = (uint16_t)(6 + (next[1] & 0x7F));
  return size <= left ? size : 0;
}

/* Answers the client up to its next message, which stays in the buffer for the next receive. */
static uint8_t panio_http_ws_answer(panio_http_conn_t *conn) {
  uint16_t size;
  while ((size = panio_http_ws_control(conn)) > 0) {
    size_t used;
    panio_ws_result_t found = panio_ws_feed(&conn->ws, conn->rx_buf + conn->ws_pos, size, &used);
    conn->ws_pos = (uint16_t)(conn->ws_pos + used);
    if (found != PANIO_WS_MORE) return panio_http_ws_reply(conn, found);
  }
  return PANIO_HTTP_WS_DONE;
}

/* Frames what is in the buffer already, or says why not. */
static void panio_http_ws_frame(panio_http_conn_t *conn, panio_http_ws_send_op_t *op) {
  size_t len = 0;
  if (op->is_cut) {
    op->write.result.error = PANIO_SYM_buffer_overflow;
  } else if (!panio_http_is_open(conn)) {
    op->write.result.error = PANIO_SYM_closed;
  } else {
    len = panio_ws_encode((uint8_t *)conn->tx_buf, sizeof conn->tx_buf,
                          (panio_ws_result_t)op->kind, conn->tx_buf, op->size);
    op->write.result.ok = len > 0;
    op->write.result.error = PANIO_SYM_io_error;
  }
  op->write.is_idle = len == 0;
  panio_http_send_piece(conn, len);
}

/* A program that only sends would not notice pings, or that the client has left. */
static panio_poll_t panio_http_ws_send(panio_http_conn_t *conn, panio_http_ws_send_op_t *op,
                                       const panio_ctx_t *ctx) {
  for (;;) {
    switch (op->step) {
      case PANIO_HTTP_WS_READ:
        op->step = PANIO_HTTP_WS_ARRIVED;
        if (panio_http_ws_look(conn, ctx)) return PANIO_POLL_PENDING;
        break;
      case PANIO_HTTP_WS_ARRIVED:
        conn->ws_size = (uint16_t)(conn->ws_size + conn->drained);
        op->step = PANIO_HTTP_WS_FEED;
        break;
      case PANIO_HTTP_WS_FEED:
        op->step = panio_http_ws_answer(conn);
        if (op->step == PANIO_HTTP_WS_DONE) panio_http_ws_frame(conn, op);
        break;
      case PANIO_HTTP_WS_REPLY:
        if (panio_http_is_sending(conn, ctx)) return PANIO_POLL_PENDING;
        op->step = PANIO_HTTP_WS_FEED;
        break;
      case PANIO_HTTP_WS_LEAVE:
        if (panio_http_ws_leaves(conn, ctx)) return PANIO_POLL_PENDING;
        op->step = PANIO_HTTP_WS_FEED;
        break;
      default:
        return panio_http_write(conn, &op->write, ctx);
    }
  }
}
