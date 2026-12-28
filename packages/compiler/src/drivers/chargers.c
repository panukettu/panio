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
  uint16_t batteryMv, busMv, batteryMa, busMa;
  bool charging, discharging, fastCharge;
} panio_ip236x_reading_t;

typedef struct {
  panio_err_t err;
  uint8_t step, retries, rx[10];
  struct {
    bool ok;
    uint8_t error;
    panio_ip236x_reading_t value;
  } result;
} panio_ip236x_op_t;

/* @snippet panio_ip236x_read */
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
  panio_ip236x_reading_t *value = &op->result.value;
  uint8_t mode = chip == PANIO_IP2369 ? op->rx[0] : op->rx[1];
  value->charging = (op->rx[0] & 0x20) != 0;
  value->discharging = chip != PANIO_IP2363 && (op->rx[0] & 8) != 0;
  value->fastCharge = (mode & 0xc0) == 0x40;
  value->batteryMv = panio_charger_word(op->rx + 2);
  value->busMv = panio_charger_word(op->rx + 4);
  value->batteryMa = panio_charger_word(op->rx + 6);
  value->busMa = panio_charger_word(op->rx + 8);
}

static panio_poll_t panio_ip236x_read(panio_ip236x_t *dev, panio_ip236x_op_t *op,
                                      const panio_ctx_t *ctx) {
  static const uint8_t regs[] = {0x31, 0x32, 0x50, 0x51, 0x52, 0x53, 0x6e, 0x6f, 0x70, 0x71};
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
    panio_err_t status = panio_hal_i2c_write_read_async(
        dev->bus, dev->address, regs + index, 1, op->rx + index, 1, ctx->task_id, &op->err);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (op->result.ok) panio_ip236x_decode(dev->chip, op);
  else op->result.error = panio_i2c_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_sw2303_op_t */
typedef struct {
  uint8_t bus, address;
  bool busy;
} panio_sw2303_t;
typedef struct {
  uint16_t busMv, busMa;
  uint8_t protocol;
  bool online;
} panio_sw2303_reading_t;
typedef struct {
  panio_err_t err;
  uint8_t rx[4], step, retries;
  struct {
    bool ok;
    uint8_t error;
    panio_sw2303_reading_t value;
  } result;
} panio_sw2303_op_t;

/* @snippet panio_sw2303_read */
static panio_poll_t panio_sw2303_read(panio_sw2303_t *dev, panio_sw2303_op_t *op,
                                      const panio_ctx_t *ctx) {
  static const uint8_t regs[] = {0x01, 0x06, 0x31, 0x33};
  if (!op->step && dev->busy) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return PANIO_POLL_PENDING;
  }
  if (op->err == PANIO_OK && op->step < sizeof regs) {
    panio_err_t status = panio_hal_i2c_write_read_async(
        dev->bus, dev->address, regs + op->step, 1, op->rx + op->step, 1, ctx->task_id, &op->err);
    if (status == PANIO_OK) dev->busy = true;
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->busy = false;
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) {
    op->result.error = panio_i2c_error(op->err);
  } else {
    panio_sw2303_reading_t *value = &op->result.value;
    value->online = op->rx[0] != 0;
    value->protocol = op->rx[1] & 15;
    value->busMv = op->rx[2] * 120u;
    value->busMa = op->rx[3] * 50u;
  }
  return PANIO_POLL_READY;
}
