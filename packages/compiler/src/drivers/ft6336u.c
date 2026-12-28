/* @snippet panio_ft6336u_init */
/* Panels carry either of two vendor IDs, 0x11 and 0x01. */
static panio_poll_t panio_ft6336u_init(panio_regs_t *dev, panio_regs_init_op_t *op,
                                       const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {{PANIO_REGS_EXPECT, 0xA8, 0x11},
                                                          {PANIO_REGS_EXPECT, 0xA3, 0x64},
                                                          {PANIO_REGS_END}};
  if (op->io.step == 1 && op->io.id == 0x01) op->io.expected = 0x01;
  return panio_regs_init(dev, op, script, NULL, ctx);
}

/* @snippet panio_ft6336u_read */
/* The upper bits of a coordinate's first byte hold the event or the id of the touch. */
static uint16_t panio_ft6336u_position(const uint8_t *rx) {
  return panio_i2c_word(rx) & 0x0FFFu;
}

static panio_poll_t panio_ft6336u_read(panio_regs_t *dev, panio_ft6336u_op_t *op,
                                       const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {{PANIO_REGS_READ, 0x02, 11},
                                                          {PANIO_REGS_END}};
  if (panio_regs_read(dev, &op->io, script, op->rx, ctx) == PANIO_POLL_PENDING) {
    return PANIO_POLL_PENDING;
  }
  op->reading.ok = panio_regs_finish(&op->io, &op->reading.error);
  if (!op->reading.ok) return PANIO_POLL_READY;
  uint8_t touches = op->rx[0] & 0x0F;
  if (touches > 2) touches = 0; /* not a count: the chip is still starting */
  op->reading.value.touches = touches;
  op->reading.value.x = touches > 0 ? panio_ft6336u_position(&op->rx[1]) : 0;
  op->reading.value.y = touches > 0 ? panio_ft6336u_position(&op->rx[3]) : 0;
  op->reading.value.x2 = touches > 1 ? panio_ft6336u_position(&op->rx[7]) : 0;
  op->reading.value.y2 = touches > 1 ? panio_ft6336u_position(&op->rx[9]) : 0;
  return PANIO_POLL_READY;
}
