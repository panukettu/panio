/* @snippet panio_wifi_begin */
/* The first poll starts the operation unless its texts were cut or another one owns the buffers.
 * Any later poll follows its completion. */
static bool panio_wifi_begin(panio_wifi_t *wifi, panio_wifi_call_t *call) {
  if (call->started) {
    wifi->busy = false;
    return false;
  }
  call->started = true;
  if (wifi->busy) {
    call->err = PANIO_WIFI_BUSY;
  } else if (wifi->cut) {
    call->err = PANIO_WIFI_BUFFER_OVERFLOW;
  }
  wifi->cut = false;
  return call->err == PANIO_WIFI_OK;
}

/* Returns true while the task has to wait for the operation that returned err. */
static bool panio_wifi_waits(panio_wifi_t *wifi, panio_wifi_call_t *call, panio_err_t err) {
  wifi->busy = err == PANIO_OK;
  if (err != PANIO_OK) call->err = err == PANIO_ERR_BUSY ? PANIO_WIFI_BUSY : PANIO_WIFI_IO_ERROR;
  return wifi->busy;
}

static uint8_t panio_wifi_error(panio_wifi_err_t err) {
  switch (err) {
    case PANIO_WIFI_AUTH_FAILED:
      return PANIO_SYM_auth_failed;
    case PANIO_WIFI_NOT_FOUND:
      return PANIO_SYM_not_found;
    case PANIO_WIFI_TIMEOUT:
      return PANIO_SYM_timeout;
    case PANIO_WIFI_DISCONNECTED:
      return PANIO_SYM_disconnected;
    case PANIO_WIFI_DNS_FAILED:
      return PANIO_SYM_dns_failed;
    case PANIO_WIFI_CONNECT_FAILED:
      return PANIO_SYM_connect_failed;
    case PANIO_WIFI_TLS_UNSUPPORTED:
      return PANIO_SYM_tls_unsupported;
    case PANIO_WIFI_BUFFER_OVERFLOW:
      return PANIO_SYM_buffer_overflow;
    case PANIO_WIFI_BUSY:
      return PANIO_SYM_busy;
    default:
      return PANIO_SYM_io_error;
  }
}

/* @snippet panio_wifi_connect */
static panio_poll_t panio_wifi_connect(panio_wifi_t *wifi, panio_wifi_connect_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (panio_wifi_begin(wifi, &op->call)) {
    panio_err_t err =
        panio_hal_wifi_connect_async(op->ssid, op->password, ctx->task_id, &op->call.err);
    if (panio_wifi_waits(wifi, &op->call, err)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->call.err == PANIO_WIFI_OK;
  if (op->result.ok) {
    op->result.value.ip = panio_hal_wifi_ip();
    op->result.value.rssi = panio_hal_wifi_rssi();
  } else {
    op->result.error = panio_wifi_error(op->call.err);
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_wifi_http */
/* A GET has neither body nor content type. */
static panio_poll_t panio_wifi_http(panio_wifi_t *wifi, panio_wifi_http_op_t *op,
                                    const panio_ctx_t *ctx) {
  if (panio_wifi_begin(wifi, &op->call)) {
    panio_err_t err = panio_hal_wifi_http_async(
        op->body == NULL ? PANIO_HTTP_GET : PANIO_HTTP_POST, op->url, op->body, op->content_type,
        wifi->rx_buf, sizeof wifi->rx_buf, &op->result.value.status, &op->result.value.length,
        ctx->task_id, &op->call.err);
    if (panio_wifi_waits(wifi, &op->call, err)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->call.err == PANIO_WIFI_OK;
  if (op->result.ok) {
    op->result.value.body = wifi->rx_buf;
  } else {
    op->result.error = panio_wifi_error(op->call.err);
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_wifi_start_ap */
static panio_poll_t panio_wifi_start_ap(panio_wifi_t *wifi, panio_wifi_start_ap_op_t *op,
                                        const panio_ctx_t *ctx) {
  if (panio_wifi_begin(wifi, &op->call)) {
    panio_err_t err = panio_hal_wifi_start_ap_async(op->ssid, op->password, op->channel,
                                                    ctx->task_id, &op->call.err);
    if (panio_wifi_waits(wifi, &op->call, err)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->call.err == PANIO_WIFI_OK;
  if (op->result.ok) {
    op->result.value.ssid = wifi->ap_ssid_buf;
    op->result.value.ip = panio_hal_wifi_ap_ip();
    op->result.value.channel = op->channel == 0 ? 1 : op->channel;
  } else {
    op->result.error = panio_wifi_error(op->call.err);
  }
  return PANIO_POLL_READY;
}
