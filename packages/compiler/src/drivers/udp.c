/* @snippet panio_udp_bind */
static bool panio_udp_bind(const panio_udp_t *udp, uint16_t *port, uint8_t *error) {
  panio_err_t err =
      panio_hal_udp_bind(udp->slot, udp->port, udp->rx, udp->max_packet, udp->depth, port);
  *error = err == PANIO_ERR_BUSY ? PANIO_SYM_busy : PANIO_SYM_io_error;
  return err == PANIO_OK;
}

/* @snippet panio_udp_close */
static void panio_udp_close(const panio_udp_t *udp) { panio_hal_udp_close(udp->slot); }

/* @snippet panio_udp_is_open */
static bool panio_udp_is_open(const panio_udp_t *udp) { return panio_hal_udp_is_open(udp->slot); }

/* @snippet panio_udp_port */
static uint16_t panio_udp_port(const panio_udp_t *udp) { return panio_hal_udp_port(udp->slot); }

/* @snippet panio_udp_waits */
/* The first poll waits, unless the HAL has refused the call. Any later one follows its wake. */
static bool panio_udp_waits(panio_udp_call_t *call) {
  bool waits = call->waits;
  call->waits = false;
  return waits;
}

/* @snippet panio_udp_finish */
/* Returns whether the call has succeeded, and why not in error. */
static bool panio_udp_finish(const panio_udp_call_t *call, uint8_t *error) {
  if (call->refused != PANIO_OK) {
    *error = call->refused == PANIO_ERR_BUSY ? PANIO_SYM_busy : PANIO_SYM_io_error;
    return false;
  }
  switch (call->err) {
    case PANIO_UDP_OK:
      return true;
    case PANIO_UDP_CLOSED:
      *error = PANIO_SYM_closed;
      return false;
    case PANIO_UDP_TIMEOUT:
      *error = PANIO_SYM_timeout;
      return false;
    case PANIO_UDP_BUFFER_OVERFLOW:
      *error = PANIO_SYM_buffer_overflow;
      return false;
    case PANIO_UDP_INVALID_ADDR:
      *error = PANIO_SYM_invalid_addr;
      return false;
    default:
      *error = PANIO_SYM_io_error;
      return false;
  }
}

/* @snippet panio_udp_send */
/* The HAL copies the address and the data before it returns. */
static void panio_udp_send(const panio_udp_t *udp, panio_udp_send_op_t *op, const char *ip,
                           uint16_t port, const uint8_t *data, uint16_t len,
                           const panio_ctx_t *ctx) {
  *op = (panio_udp_send_op_t){0};
  op->call.refused =
      panio_hal_udp_send_async(udp->slot, ip, port, data, len, ctx->task_id, &op->call.err);
  op->call.waits = op->call.refused == PANIO_OK;
}

/* @snippet panio_udp_recv */
static void panio_udp_recv(const panio_udp_t *udp, panio_udp_recv_op_t *op, uint8_t *bytes,
                           uint16_t cap, uint32_t timeout_ms, const panio_ctx_t *ctx) {
  *op = (panio_udp_recv_op_t){0};
  op->call.refused =
      panio_hal_udp_recv_async(udp->slot, bytes, cap, timeout_ms, &op->len, op->ip, &op->port,
                               ctx->task_id, &op->call.err);
  op->call.waits = op->call.refused == PANIO_OK;
}

/* @snippet panio_udp_received */
/* Copies the packet into an array of size elements, and returns whether that has set any. */
static bool panio_udp_received(panio_udp_recv_op_t *op, const uint8_t *bytes, uint8_t *data,
                               uint16_t size) {
  uint16_t len = op->len < size ? op->len : size;
  if (len < op->len) op->call.err = PANIO_UDP_BUFFER_OVERFLOW;
  if (len > 0) memcpy(data, bytes, len);
  op->result.ok = panio_udp_finish(&op->call, &op->result.error);
  op->result.value.port = op->port;
  op->result.value.length = op->len;
  return len > 0;
}

/* @snippet panio_udp_sender */
_Static_assert(sizeof((panio_udp_t *)0)->ip / sizeof((panio_udp_t *)0)->ip[0] == PANIO_MAX_TASKS,
               "each task keeps the address of a sender");

/* The address outlives the operation, until the same task gets the next packet of the socket. */
static const char *panio_udp_sender(panio_udp_t *udp, const panio_udp_recv_op_t *op,
                                    const panio_ctx_t *ctx) {
  char *ip = udp->ip[ctx->task_id];
  memcpy(ip, op->ip, sizeof op->ip);
  return ip;
}
