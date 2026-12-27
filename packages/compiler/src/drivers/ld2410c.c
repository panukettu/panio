/* @snippet panio_ld2410c_init */
static void panio_ld2410c_init(const panio_ld2410c_t *dev) {
  panio_hal_uart_configure(dev->bus, dev->tx, dev->rx, dev->baud);
}

/* @snippet panio_ld2410c_read */
/* F4 F3 F2 F1, payload length, payload, F8 F7 F6 F5. The payload is a type, AA, the target,
 * engineering data, 55 00. */
enum {
  PANIO_LD2410C_HEAD = 6,
  PANIO_LD2410C_WRAP = 10,
  PANIO_LD2410C_MIN_PAYLOAD = 13,
};

static bool panio_ld2410c_counts_down(const uint8_t *bytes, uint8_t first, uint8_t count) {
  for (uint8_t i = 0; i < count; i++) {
    if (bytes[i] != first - i) return false;
  }
  return true;
}

static uint16_t panio_ld2410c_u16(const uint8_t *bytes) {
  return (uint16_t)(bytes[0] | (uint16_t)bytes[1] << 8);
}

/* Bytes to take off the front: a whole frame, one that starts no frame, or 0 to wait for more. */
static uint8_t panio_ld2410c_scan(const panio_ld2410c_t *dev) {
  const uint8_t *frame = dev->frame;
  if (!panio_ld2410c_counts_down(frame, 0xF4, dev->len < 4 ? dev->len : 4)) return 1;
  if (dev->len < PANIO_LD2410C_HEAD) return 0;
  uint16_t payload = panio_ld2410c_u16(&frame[4]);
  if (payload < PANIO_LD2410C_MIN_PAYLOAD || payload > sizeof dev->frame - PANIO_LD2410C_WRAP) {
    return 1;
  }
  uint8_t size = (uint8_t)(payload + PANIO_LD2410C_WRAP);
  if (dev->len < size) return 0;
  const uint8_t *foot = &frame[size - 4];
  bool typed = (frame[6] == 0x01 || frame[6] == 0x02) && frame[7] == 0xAA;
  bool closed = foot[-2] == 0x55 && foot[-1] == 0x00 && panio_ld2410c_counts_down(foot, 0xF8, 4);
  return typed && closed ? size : 1;
}

/* Later frames replace earlier ones. */
static void panio_ld2410c_decode(panio_ld2410c_t *dev, panio_ld2410c_op_t *op) {
  const uint8_t *target = &dev->frame[8];
  for (uint8_t size = panio_ld2410c_scan(dev); size != 0; size = panio_ld2410c_scan(dev)) {
    if (size != 1) {
      op->result.ok = true;
      op->result.value.targetState = target[0];
      op->result.value.movingDistanceCm = panio_ld2410c_u16(&target[1]);
      op->result.value.movingEnergy = target[3];
      op->result.value.stationaryDistanceCm = panio_ld2410c_u16(&target[4]);
      op->result.value.stationaryEnergy = target[6];
      op->result.value.detectionDistanceCm = panio_ld2410c_u16(&target[7]);
    }
    dev->len -= size;
    memmove(dev->frame, &dev->frame[size], dev->len);
  }
}

/* Resolves with the newest frame: while reads fill the buffer, the HAL holds later bytes. */
static panio_poll_t panio_ld2410c_read(panio_ld2410c_t *dev, panio_ld2410c_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (!op->started && dev->busy) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  bool drained = false;
  if (op->started) {
    /* An overrun lost bytes behind the received ones; decoding resyncs after the gap. */
    if (op->err == PANIO_ERR_OVERRUN) op->err = PANIO_OK;
    dev->len = op->err == PANIO_OK ? (uint8_t)(dev->len + op->received) : 0;
    drained = dev->len < sizeof dev->frame;
    panio_ld2410c_decode(dev, op);
  }
  if (op->err == PANIO_OK && !(op->result.ok && drained)) {
    dev->busy = true;
    op->started = true;
    panio_err_t status = panio_hal_uart_read_async(
        dev->bus, &dev->frame[dev->len], (uint16_t)(sizeof dev->frame - dev->len), &op->received,
        ctx->task_id, &op->err);
    if (status == PANIO_OK) return PANIO_POLL_PENDING;
    op->err = status;
  }
  dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = PANIO_SYM_framing;
  return PANIO_POLL_READY;
}
