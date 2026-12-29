/* @snippet panio_charger_word */
static uint16_t panio_charger_word(const uint8_t *rx) {
  return (uint16_t)rx[0] | ((uint16_t)rx[1] << 8);
}

/* @snippet panio_ip236x_read */
/* In the order that the compiler numbers them. */
enum { PANIO_IP2368, PANIO_IP2366, PANIO_IP2363, PANIO_IP2369 };

static bool panio_ip236x_wake(const panio_ip236x_t *dev, const panio_ctx_t *ctx) {
  if (dev->chip == PANIO_IP2363 || dev->int_pin == PANIO_PIN_NONE) return false;
  panio_hal_gpio_configure(dev->int_pin, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  if (panio_hal_gpio_read(dev->int_pin)) return false;
  panio_hal_gpio_configure(dev->int_pin, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_write(dev->int_pin, true);
  panio_rt_sleep_ms(ctx->rt, ctx->task_id, 100);
  return true;
}

static void panio_ip236x_decode(uint8_t chip, panio_ip236x_op_t *op) {
  uint8_t mode = chip == PANIO_IP2369 ? op->rx[0] : op->rx[1];
  op->result.value.charging = (op->rx[0] & 0x20) != 0;
  op->result.value.discharging = chip != PANIO_IP2363 && (op->rx[0] & 8) != 0;
  op->result.value.fastCharge = (mode & 0xc0) == 0x40;
  op->result.value.batteryMv = panio_charger_word(op->rx + 2);
  op->result.value.busMv = panio_charger_word(op->rx + 4);
  op->result.value.batteryMa = panio_charger_word(op->rx + 6);
  op->result.value.busMa = panio_charger_word(op->rx + 8);
}

static panio_poll_t panio_ip236x_read(panio_ip236x_t *dev, panio_ip236x_op_t *op,
                                      const panio_ctx_t *ctx) {
  static const uint8_t regs[] PANIO_PROGMEM = {0x31, 0x32, 0x50, 0x51, 0x52, 0x53, 0x6e, 0x6f, 0x70, 0x71};
  if (!op->step && dev->busy) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  if (!op->step) {
    dev->busy = true;
    op->step = 1;
    if (panio_ip236x_wake(dev, ctx)) return PANIO_POLL_PENDING;
    op->step = 2;
  } else if (op->step == 1) {
    panio_hal_gpio_configure(dev->int_pin, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
    op->step = 2;
  }
  uint8_t index = op->step - 2;
  if (op->err == PANIO_OK && index < sizeof regs) {
    op->tx = PANIO_READ_U8(&regs[index]);
    panio_err_t status = panio_hal_i2c_write_read_async(
        dev->bus, dev->address, &op->tx, 1, op->rx + index, 1, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (op->result.ok) panio_ip236x_decode(dev->chip, op);
  else op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_sw2303_read */
static panio_poll_t panio_sw2303_read(panio_sw2303_t *dev, panio_sw2303_op_t *op,
                                      const panio_ctx_t *ctx) {
  static const uint8_t regs[] PANIO_PROGMEM = {0x01, 0x06, 0x31, 0x33};
  if (!op->step && dev->busy) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  if (op->err == PANIO_OK && op->step < sizeof regs) {
    op->tx = PANIO_READ_U8(&regs[op->step]);
    panio_err_t status = panio_hal_i2c_write_read_async(
        dev->bus, dev->address, &op->tx, 1, op->rx + op->step, 1, ctx->task_id, &op->err);
    if (status == PANIO_OK) dev->busy = true;
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = panio_i2c_error(op->err);
  } else {
    op->result.value.online = op->rx[0] != 0;
    op->result.value.protocol = op->rx[1] & 15;
    op->result.value.busMv = op->rx[2] * 120u;
    op->result.value.busMa = op->rx[3] * 50u;
  }
  return PANIO_POLL_READY;
}
