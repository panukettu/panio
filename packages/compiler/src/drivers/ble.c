/* @snippet panio_ble_error */
static uint8_t panio_ble_error(panio_ble_err_t err) {
  switch (err) {
    case PANIO_BLE_BUSY:
      return PANIO_SYM_busy;
    case PANIO_BLE_NOT_CONNECTED:
      return PANIO_SYM_not_connected;
    case PANIO_BLE_INVALID_UUID:
      return PANIO_SYM_invalid_uuid;
    case PANIO_BLE_BUFFER_OVERFLOW:
      return PANIO_SYM_buffer_overflow;
    case PANIO_BLE_IO_ERROR:
      return PANIO_SYM_io_error;
    default:
      return PANIO_SYM_init_failed;
  }
}

/* @snippet panio_ble_start */
static panio_poll_t panio_ble_start(panio_ble_start_op_t *op, const panio_ctx_t *ctx) {
  if (!op->started) {
    op->started = true;
    panio_err_t err = panio_hal_ble_start_adv_async(ctx->task_id, &op->err);
    if (err == PANIO_OK) return PANIO_POLL_PENDING;
    op->err = err == PANIO_ERR_BUSY ? PANIO_BLE_BUSY : PANIO_BLE_INIT_FAILED;
  }
  op->result.ok = op->err == PANIO_BLE_OK;
  if (!op->result.ok) op->result.error = panio_ble_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_ble_get_bool */
/* A characteristic that nobody has written yet is empty and reads as zero. */
static bool panio_ble_get_bool(uint8_t id) {
  uint8_t byte = 0;
  panio_hal_ble_char_read(id, &byte, sizeof byte);
  return byte != 0;
}

/* @snippet panio_ble_get_u32 */
static uint32_t panio_ble_get_u32(uint8_t id) {
  uint8_t bytes[4] = {0};
  panio_hal_ble_char_read(id, bytes, sizeof bytes);
  return (uint32_t)bytes[0] | (uint32_t)bytes[1] << 8 | (uint32_t)bytes[2] << 16 |
         (uint32_t)bytes[3] << 24;
}

/* @snippet panio_ble_get_i32 */
static int32_t panio_ble_get_i32(uint8_t id) { return (int32_t)panio_ble_get_u32(id); }

/* @snippet panio_ble_get_f32 */
static float panio_ble_get_f32(uint8_t id) {
  uint32_t bits = panio_ble_get_u32(id);
  float value;
  memcpy(&value, &bits, sizeof value);
  return value;
}

/* @snippet panio_ble_get_text */
static const char *panio_ble_get_text(uint8_t id, char *chars, uint16_t cap) {
  uint16_t len = panio_hal_ble_char_read(id, (uint8_t *)chars, (uint16_t)(cap - 1));
  chars[len] = '\0';
  return chars;
}

/* @snippet panio_ble_set_bool */
static void panio_ble_set_bool(uint8_t id, bool value, bool notify) {
  uint8_t byte = value;
  panio_hal_ble_char_write(id, &byte, sizeof byte, notify);
}

/* @snippet panio_ble_set_u32 */
static void panio_ble_set_u32(uint8_t id, uint32_t value, bool notify) {
  const uint8_t bytes[] = {(uint8_t)value, (uint8_t)(value >> 8), (uint8_t)(value >> 16),
                           (uint8_t)(value >> 24)};
  panio_hal_ble_char_write(id, bytes, sizeof bytes, notify);
}

/* @snippet panio_ble_set_i32 */
static void panio_ble_set_i32(uint8_t id, int32_t value, bool notify) {
  panio_ble_set_u32(id, (uint32_t)value, notify);
}

/* @snippet panio_ble_set_f32 */
static void panio_ble_set_f32(uint8_t id, float value, bool notify) {
  uint32_t bits;
  memcpy(&bits, &value, sizeof bits);
  panio_ble_set_u32(id, bits, notify);
}

/* @snippet panio_ble_set_text */
static void panio_ble_set_text(uint8_t id, const char *chars, bool notify) {
  panio_hal_ble_char_write(id, (const uint8_t *)chars, (uint16_t)strlen(chars), notify);
}
