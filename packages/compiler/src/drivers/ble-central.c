/* @snippet panio_ble_waits */
/* The HAL wakes the task once for a call that it takes, and never for one that it refuses. */
static bool panio_ble_waits(panio_ble_call_t *call, panio_err_t status) {
  call->started = true;
  switch (status) {
    case PANIO_OK:
      return true;
    case PANIO_ERR_BUSY:
      call->err = PANIO_BLE_BUSY;
      return false;
    case PANIO_ERR_INVALID:
      call->err = PANIO_BLE_IO_ERROR;
      return false;
    default:
      call->err = PANIO_BLE_INIT_FAILED;
      return false;
  }
}

/* @snippet panio_ble_finish */
static bool panio_ble_finish(const panio_ble_call_t *call, uint8_t *error) {
  if (call->err != PANIO_BLE_OK) *error = panio_ble_error(call->err);
  return call->err == PANIO_BLE_OK;
}

/* @snippet panio_ble_scan */
/* A name is cut without a look at its characters, and nothing says that it is UTF-8. */
static void panio_ble_check_name(char *name) {
  uint8_t *bytes = (uint8_t *)name;
  uint16_t len = (uint16_t)strlen(name);
  for (uint16_t at = 0; at < len;) {
    uint8_t width = panio_utf8_width(bytes + at, (uint16_t)(len - at));
    if (width == 0) bytes[at] = '?';
    at = (uint16_t)(at + (width == 0 ? 1 : width));
  }
}

/* The list of one scan has to be read before the next one starts to replace it. */
static panio_err_t panio_ble_start_scan(panio_ble_central_t *dev, panio_ble_scan_op_t *op,
                                        uint8_t task_id) {
  if (dev->busy) return PANIO_ERR_BUSY;
  panio_err_t err = panio_hal_ble_scan_async(op->duration_ms, dev->found, op->cap, &op->count,
                                             task_id, &op->call.err);
  dev->busy = err == PANIO_OK;
  return err;
}

static panio_poll_t panio_ble_scan(panio_ble_central_t *dev, panio_ble_scan_op_t *op,
                                   const panio_ctx_t *ctx) {
  if (!op->call.started) {
    if (panio_ble_waits(&op->call, panio_ble_start_scan(dev, op, ctx->task_id))) {
      return PANIO_POLL_PENDING;
    }
  } else {
    dev->busy = false;
  }
  op->result.ok = panio_ble_finish(&op->call, &op->result.error);
  for (uint8_t i = 0; op->result.ok && i < op->count; i++) {
    panio_ble_check_name(dev->found[i].name);
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_ble_connect */
static panio_poll_t panio_ble_connect(panio_ble_connect_op_t *op, const panio_ctx_t *ctx) {
  if (!op->call.started &&
      panio_ble_waits(&op->call, panio_hal_ble_connect_async(op->addr, op->addr_type,
                                                             op->timeout_ms, ctx->task_id,
                                                             &op->call.err))) {
    return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_ble_finish(&op->call, &op->result.error);
  return PANIO_POLL_READY;
}

/* @snippet panio_ble_received */
/* A value that is too long still fills the array. */
static panio_poll_t panio_ble_received(panio_ble_get_op_t *op) {
  op->result.ok = panio_ble_finish(&op->call, &op->result.error);
  op->result.value = op->len;
  if (!op->result.ok) op->len = op->call.err == PANIO_BLE_BUFFER_OVERFLOW ? op->cap : 0;
  return PANIO_POLL_READY;
}

/* @snippet panio_ble_read */
static panio_poll_t panio_ble_read(panio_ble_get_op_t *op, const panio_ctx_t *ctx) {
  if (!op->call.started &&
      panio_ble_waits(&op->call, panio_hal_ble_gatt_read_async(
                                     op->service_uuid, op->char_uuid, op->data, op->cap, &op->len,
                                     ctx->task_id, &op->call.err))) {
    return PANIO_POLL_PENDING;
  }
  return panio_ble_received(op);
}

/* @snippet panio_ble_subscribe */
static panio_poll_t panio_ble_subscribe(panio_ble_get_op_t *op, const panio_ctx_t *ctx) {
  if (!op->call.started &&
      panio_ble_waits(&op->call, panio_hal_ble_gatt_subscribe_async(
                                     op->service_uuid, op->char_uuid, op->data, op->cap, &op->len,
                                     op->timeout_ms, ctx->task_id, &op->call.err))) {
    return PANIO_POLL_PENDING;
  }
  return panio_ble_received(op);
}

/* @snippet panio_ble_write */
static panio_poll_t panio_ble_write(panio_ble_put_op_t *op, const panio_ctx_t *ctx) {
  if (!op->call.started &&
      panio_ble_waits(&op->call, panio_hal_ble_gatt_write_async(
                                     op->service_uuid, op->char_uuid, op->data, op->len,
                                     op->with_response, ctx->task_id, &op->call.err))) {
    return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_ble_finish(&op->call, &op->result.error);
  return PANIO_POLL_READY;
}
