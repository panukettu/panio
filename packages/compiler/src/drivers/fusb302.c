/* @snippet panio_fusb302_op_t */
typedef struct {
  uint8_t bus, address, message_id;
  bool busy;
} panio_fusb302_t;
typedef struct {
  uint8_t index;
  uint16_t voltageMv, currentMa;
} panio_fixed_pdo_t;

typedef struct {
  panio_err_t err;
  uint8_t step, retries, polls, index, cc1, type, objects, expected;
  uint16_t max_current_ma;
  uint8_t tx[16], rx[32];
  struct {
    bool ok;
    uint8_t error;
    union {
      uint8_t cc;
      struct {
        uint8_t count;
        panio_fixed_pdo_t pdos[7];
      } capabilities;
    } value;
  } result;
} panio_fusb302_op_t;

enum { PANIO_PD_SOURCE_CAPS = 1, PANIO_PD_ACCEPT = 3, PANIO_PD_PS_RDY = 6 };

/* @snippet panio_fusb302_finish */
static panio_poll_t panio_fusb302_finish(panio_fusb302_t *dev, panio_fusb302_op_t *op,
                                         uint8_t error) {
  if (op->step) dev->busy = false;
  if (op->err != PANIO_OK) error = panio_i2c_error(op->err);
  op->result.error = error;
  op->result.ok = error == 0;
  return PANIO_POLL_READY;
}

/* @snippet panio_fusb302_transfer */
static panio_poll_t panio_fusb302_transfer(panio_fusb302_t *dev, panio_fusb302_op_t *op,
                                           const panio_ctx_t *ctx, uint8_t reg, uint8_t tx_len,
                                           uint8_t rx_len) {
  if (!op->step && dev->busy) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  op->tx[0] = reg;
  panio_err_t status;
  if (rx_len) {
    status = panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx, rx_len,
                                            ctx->task_id, &op->err);
  } else {
    status =
        panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, tx_len, ctx->task_id, &op->err);
  }
  if (status == PANIO_OK) dev->busy = true;
  if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  return panio_fusb302_finish(dev, op, 0);
}

/* @snippet panio_fusb302_set */
static panio_poll_t panio_fusb302_set(panio_fusb302_t *dev, panio_fusb302_op_t *op,
                                      const panio_ctx_t *ctx, uint8_t reg, uint8_t value) {
  op->tx[1] = value;
  return panio_fusb302_transfer(dev, op, ctx, reg, 2, 0);
}

/* @snippet panio_fusb302_init */
static panio_poll_t panio_fusb302_init(panio_fusb302_t *dev, panio_fusb302_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return panio_fusb302_finish(dev, op, 0);
  switch (op->step) {
    case 0: return panio_fusb302_transfer(dev, op, ctx, 0x01, 1, 1);
    case 1:
      if ((op->rx[0] & 0xf0) != 0x90) {
        return panio_fusb302_finish(dev, op, PANIO_SYM_wrong_chip_id);
      }
      dev->message_id = 0;
      return panio_fusb302_set(dev, op, ctx, 0x0c, 1);
    case 2: return panio_fusb302_set(dev, op, ctx, 0x0b, 15);
    case 3: return panio_fusb302_set(dev, op, ctx, 0x03, 0x24);
    case 4: return panio_fusb302_set(dev, op, ctx, 0x09, 7);
    case 5: return panio_fusb302_set(dev, op, ctx, 0x06, 0x40);
    default: return panio_fusb302_finish(dev, op, 0);
  }
}

/* @snippet panio_fusb302_detect_cc */
static uint8_t panio_fusb302_orientation(uint8_t cc1, uint8_t cc2) {
  if (cc1 == cc2) return 0;
  return cc1 > cc2 ? 1 : 2;
}

static panio_poll_t panio_fusb302_detect_cc(panio_fusb302_t *dev, panio_fusb302_op_t *op,
                                            const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return panio_fusb302_finish(dev, op, 0);
  switch (op->step) {
    case 0: return panio_fusb302_set(dev, op, ctx, 2, 7);
    case 1:
    case 4:
      op->step++;
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    case 2:
    case 5: return panio_fusb302_transfer(dev, op, ctx, 0x40, 1, 1);
    case 3: op->cc1 = op->rx[0] & 3; return panio_fusb302_set(dev, op, ctx, 2, 11);
    case 6:
      op->result.value.cc = panio_fusb302_orientation(op->cc1, op->rx[0] & 3);
      return panio_fusb302_set(dev, op, ctx, 2, 3 | (op->result.value.cc << 2));
    case 7: return panio_fusb302_set(dev, op, ctx, 0x07, 0x04);
    case 8: return panio_fusb302_set(dev, op, ctx, 3, 0x24 | op->result.value.cc);
    default: return panio_fusb302_finish(dev, op, 0);
  }
}

/* @snippet panio_fusb302_receive */
static panio_poll_t panio_fusb302_next(panio_fusb302_t *dev, panio_fusb302_op_t *op,
                                       const panio_ctx_t *ctx, bool empty) {
  if (++op->polls >= 120) return panio_fusb302_finish(dev, op, PANIO_SYM_timeout);
  op->step = 1;
  if (!empty) return panio_fusb302_transfer(dev, op, ctx, 0x41, 1, 1);
  panio_rt_sleep_ms(ctx->rt, ctx->task_id, 5);
  return PANIO_POLL_PENDING;
}

static panio_poll_t panio_fusb302_message(panio_fusb302_t *dev, panio_fusb302_op_t *op,
                                          const panio_ctx_t *ctx) {
  if (!op->objects && (op->type == 4 || op->type == 12)) {
    return panio_fusb302_finish(dev, op, PANIO_SYM_rejected);
  }
  if (op->type != op->expected || (op->expected == PANIO_PD_SOURCE_CAPS) != (op->objects > 0)) {
    return panio_fusb302_next(dev, op, ctx, false);
  }
  if (op->expected != PANIO_PD_ACCEPT) return panio_fusb302_finish(dev, op, 0);
  op->expected = PANIO_PD_PS_RDY;
  op->polls = 0;
  op->step = 1;
  return panio_fusb302_transfer(dev, op, ctx, 0x41, 1, 1);
}

static panio_poll_t panio_fusb302_receive(panio_fusb302_t *dev, panio_fusb302_op_t *op,
                                          const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return panio_fusb302_finish(dev, op, 0);
  switch (op->step) {
    case 1: return panio_fusb302_transfer(dev, op, ctx, 0x41, 1, 1);
    case 2:
      if (op->rx[0] & 0x20) return panio_fusb302_next(dev, op, ctx, true);
      return panio_fusb302_transfer(dev, op, ctx, 0x40, 1, 1);
    case 3:
      if (!(op->rx[0] & 0x10)) break;
      return panio_fusb302_transfer(dev, op, ctx, 0x43, 1, 3);
    case 4:
      if ((op->rx[0] & 0xe0) != 0xe0 || (op->rx[2] & 0x80)) break;
      op->objects = (op->rx[2] >> 4) & 7;
      op->type = op->rx[1] & 31;
      /* Four CRC bytes follow even a control message with no data objects. */
      return panio_fusb302_transfer(dev, op, ctx, 0x43, 1, 4 * (op->objects + 1));
    case 5: return panio_fusb302_message(dev, op, ctx);
    case 6: break;
    default: return panio_fusb302_finish(dev, op, PANIO_SYM_framing);
  }
  op->step = 6;
  return panio_fusb302_set(dev, op, ctx, 0x07, 0x04);
}

/* @snippet panio_fusb302_read_capabilities */
static void panio_fusb302_capabilities(panio_fusb302_op_t *op) {
  op->result.value.capabilities.count = 0;
  for (uint8_t i = 0; i < op->objects; i++) {
    const uint8_t *p = op->rx + 4 * i;
    if (!(p[3] & 0xc0)) {
      uint8_t slot = op->result.value.capabilities.count++;
      panio_fixed_pdo_t *pdo = &op->result.value.capabilities.pdos[slot];
      pdo->index = i + 1;
      pdo->voltageMv = ((p[1] >> 2) | ((uint16_t)(p[2] & 15) << 6)) * 50u;
      pdo->currentMa = (p[0] | ((uint16_t)(p[1] & 3) << 8)) * 10u;
    }
  }
}

static panio_poll_t panio_fusb302_read_capabilities(panio_fusb302_t *dev, panio_fusb302_op_t *op,
                                                    const panio_ctx_t *ctx) {
  if (!op->step) {
    op->expected = PANIO_PD_SOURCE_CAPS;
    panio_poll_t poll = panio_fusb302_transfer(dev, op, ctx, 0x41, 1, 1);
    if (op->step == 1) op->step = 2;
    return poll;
  }
  panio_poll_t poll = panio_fusb302_receive(dev, op, ctx);
  if (poll == PANIO_POLL_READY && op->result.ok) panio_fusb302_capabilities(op);
  return poll;
}

/* @snippet panio_fusb302_request_pdo */
static void panio_fusb302_packet(panio_fusb302_op_t *op, uint8_t id) {
  uint32_t ma = op->max_current_ma / 10;
  uint32_t rdo = ((uint32_t)op->index << 28) | (ma << 10) | ma;
  op->tx[1] = 0x12;
  op->tx[2] = 0x12;
  op->tx[3] = 0x12;
  op->tx[4] = 0x13;
  op->tx[5] = 0x86;
  op->tx[6] = 0x42;
  op->tx[7] = 0x10 | (id << 1);
  for (uint8_t i = 0; i < 4; i++) op->tx[8 + i] = (uint8_t)(rdo >> (8 * i));
  op->tx[12] = 0xff;
  op->tx[13] = 0x14;
  op->tx[14] = 0xfe;
  op->tx[15] = 0xa1;
}

static panio_poll_t panio_fusb302_request_pdo(panio_fusb302_t *dev, panio_fusb302_op_t *op,
                                              const panio_ctx_t *ctx) {
  if (!op->step) {
    if (!op->index || op->index > 7 || !op->max_current_ma || op->max_current_ma > 10230 ||
        op->max_current_ma % 10) {
      return panio_fusb302_finish(dev, op, PANIO_SYM_invalid);
    }
    panio_fusb302_packet(op, dev->message_id);
    return panio_fusb302_transfer(dev, op, ctx, 0x43, 16, 0);
  }
  if (op->err == PANIO_OK && !op->expected) {
    op->expected = PANIO_PD_ACCEPT;
    dev->message_id = (dev->message_id + 1) & 7;
  }
  return panio_fusb302_receive(dev, op, ctx);
}
