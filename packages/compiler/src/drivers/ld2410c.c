/* @snippet panio_ld2410c_init */
static void panio_ld2410c_init(const panio_ld2410c_t *dev) {
  panio_hal_uart_configure(dev->bus, dev->tx, dev->rx, dev->baud);
}

/* @snippet panio_ld2410c_read */
/* F4 F3 F2 F1, payload length, payload, F8 F7 F6 F5. The payload is a type, AA, the target, 55 00.
 * Engineering mode adds the farthest gates, the energy of each gate and two inputs behind the
 * target. */
enum {
  PANIO_LD2410C_WRAP = 10,
  PANIO_LD2410C_BASIC = 13,
  PANIO_LD2410C_ENGINEERING = 35,
  PANIO_LD2410C_GATES = 17,
  PANIO_LD2410C_LAST_GATE = 8,
};

static uint16_t panio_ld2410c_u16(const uint8_t *bytes) {
  return (uint16_t)(bytes[0] | (uint16_t)bytes[1] << 8);
}

static bool panio_ld2410c_is_header(const uint8_t *bytes) {
  return bytes[0] == 0xF4 && bytes[1] == 0xF3 && bytes[2] == 0xF2 && bytes[3] == 0xF1;
}

/* Whether the byte at this index fits the ones before it. A header inside of a frame means that the
 * frame lost its end. */
static bool panio_ld2410c_fits(const uint8_t *frame, uint8_t at) {
  uint8_t byte = frame[at];
  if (at < 4) return byte == 0xF4 - at;
  bool basic = frame[4] == PANIO_LD2410C_BASIC;
  if (at == 4) return basic || byte == PANIO_LD2410C_ENGINEERING;
  if (at == 5) return byte == 0x00;
  if (at == 6) return byte == (basic ? 0x02 : 0x01);
  if (at == 7) return byte == 0xAA;
  uint8_t foot = frame[4] + PANIO_LD2410C_WRAP - 4;
  if (at >= foot) return byte == 0xF8 - (at - foot);
  if (at == foot - 1) return byte == 0x00;
  if (at == foot - 2) return byte == 0x55;
  bool gate = at == PANIO_LD2410C_GATES || at == PANIO_LD2410C_GATES + 1;
  if (!basic && gate) return byte <= PANIO_LD2410C_LAST_GATE;
  return !panio_ld2410c_is_header(&frame[at - 3]);
}

/* Bytes to take off the front: a whole frame, one that starts no frame, or 0 to wait for more. */
static uint8_t panio_ld2410c_scan(const panio_ld2410c_t *dev) {
  for (uint8_t at = 0; at < dev->len; at++) {
    if (!panio_ld2410c_fits(dev->frame, at)) return 1;
    if (at > 4 && at + 1 == dev->frame[4] + PANIO_LD2410C_WRAP) return at + 1;
  }
  return 0;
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

/* Resolves with the newest frame: while reads fill the buffer and leave the start of another frame,
 * the HAL holds later bytes. */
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
    bool filled = dev->len == sizeof dev->frame;
    panio_ld2410c_decode(dev, op);
    drained = !filled || dev->len == 0;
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
