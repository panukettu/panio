/* @snippet panio_charger_word */
static uint16_t panio_charger_word(const uint8_t *rx) {
  return (uint16_t)rx[0] | ((uint16_t)rx[1] << 8);
}

/* @snippet panio_ip236x_op_t */
enum { PANIO_IP2368, PANIO_IP2366, PANIO_IP2363, PANIO_IP2369 };
typedef struct {
  uint8_t bus, address, int_pin, chip;
  bool busy;
} panio_ip236x_t;

typedef struct {
  uint16_t batteryMv, busMv;
  int16_t batteryMa, busMa;
  bool charging, discharging, fastCharge;
} panio_ip236x_reading_t;

typedef struct {
  panio_err_t err;
  uint8_t step, retries, reg, rx[4];
  struct {
    bool ok;
    uint8_t error;
    panio_ip236x_reading_t value;
  } result;
} panio_ip236x_op_t;

/* @snippet panio_ip236x_read */
static panio_err_t panio_ip236x_sample(const panio_ip236x_t *dev, panio_ip236x_op_t *op,
                                       const panio_ctx_t *ctx) {
  panio_ip236x_reading_t *value = &op->result.value;
  uint8_t size = 4;
  if (op->step == 1) {
    if (dev->int_pin != PANIO_PIN_NONE) {
      panio_hal_gpio_configure(dev->int_pin, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
    }
    op->reg = 0x31;
    size = dev->chip == PANIO_IP2369 ? 1 : 2;
  } else if (op->step == 2) {
    uint8_t mode = dev->chip == PANIO_IP2369 ? op->rx[0] : op->rx[1];
    value->charging = (op->rx[0] & 0x20) != 0;
    value->discharging = dev->chip != PANIO_IP2363 && (op->rx[0] & 8) != 0;
    value->fastCharge = (mode & 0xc0) == 0x40;
    op->reg = 0x50;
  } else {
    value->batteryMv = panio_charger_word(op->rx);
    value->busMv = panio_charger_word(op->rx + 2);
    op->reg = 0x6e;
  }
  return panio_hal_i2c_write_read_async(dev->bus, dev->address, &op->reg, 1, op->rx, size,
                                        ctx->task_id, &op->err);
}

static panio_poll_t panio_ip236x_read(panio_ip236x_t *dev, panio_ip236x_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (op->step == 0 && !dev->busy) {
    dev->busy = true;
    op->step = 1;
    if (dev->int_pin != PANIO_PIN_NONE) {
      panio_hal_gpio_configure(dev->int_pin, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
      panio_hal_gpio_write(dev->int_pin, true);
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 100);
      return PANIO_POLL_PENDING;
    }
  }
  if (op->err == PANIO_OK && op->step < 4) {
    panio_err_t status = op->step ? panio_ip236x_sample(dev, op, ctx) : PANIO_ERR_BUSY;
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  if (op->step) dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = panio_i2c_error(op->err);
  } else {
    op->result.value.batteryMa = (int16_t)panio_charger_word(op->rx);
    op->result.value.busMa = (int16_t)panio_charger_word(op->rx + 2);
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_sw2303_op_t */
typedef struct {
  uint8_t bus, address;
} panio_sw2303_t;
typedef struct {
  uint16_t busMv, busMa;
  uint8_t protocol;
  bool online;
} panio_sw2303_reading_t;
typedef struct {
  panio_err_t err;
  uint8_t reg, rx[6], step, retries;
  struct {
    bool ok;
    uint8_t error;
    panio_sw2303_reading_t value;
  } result;
} panio_sw2303_op_t;

/* @snippet panio_sw2303_read */
static panio_poll_t panio_sw2303_read(const panio_sw2303_t *dev, panio_sw2303_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (!op->step) {
    op->reg = 0x01;
    panio_err_t status = panio_hal_i2c_write_read_async(dev->bus, dev->address, &op->reg, 1, op->rx,
                                                        6, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = panio_i2c_error(op->err);
  } else {
    panio_sw2303_reading_t *value = &op->result.value;
    value->protocol = op->rx[0];
    value->busMv = (panio_charger_word(op->rx + 2) & 0xfffu) * 6u;
    value->busMa = (panio_charger_word(op->rx + 4) & 0xfffu) * 5u / 2u;
    value->online = value->busMv != 0;
  }
  return PANIO_POLL_READY;
}
