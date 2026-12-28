/* @snippet panio_rc522_attach */
static panio_err_t panio_rc522_configure(const panio_rc522_t *dev) {
  return panio_hal_spi_configure(dev->bus, dev->mosi, dev->miso, dev->sck, dev->cs, dev->freq_hz,
                                 0);
}

static void panio_rc522_attach(const panio_rc522_t *dev) {
  panio_rc522_configure(dev);
  if (dev->rst == PANIO_PIN_NONE) return;
  panio_hal_gpio_configure(dev->rst, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
}

/* @snippet panio_rc522_run */
enum {
  PANIO_RC522_COMMAND = 0x01,
  PANIO_RC522_IRQS = 0x04,
  PANIO_RC522_ERRORS = 0x06,
  PANIO_RC522_FIFO = 0x09,
  PANIO_RC522_FIFO_LEVEL = 0x0A,
  PANIO_RC522_CONTROL = 0x0C,
  PANIO_RC522_ANTENNA = 0x14,
  PANIO_RC522_VERSION = 0x37
};
enum { PANIO_RC522_PAUSE = 0, PANIO_RC522_TRANSFER, PANIO_RC522_NEXT };

static panio_err_t panio_rc522_transfer(panio_rc522_t *dev, panio_rc522_op_t *op,
                                        const panio_ctx_t *ctx) {
#ifdef PANIO_RC522_SHARED_BUS
  panio_err_t configured = panio_rc522_configure(dev);
  if (configured != PANIO_OK) return configured;
#endif
  return panio_hal_spi_transfer_async(dev->bus, dev->tx, dev->rx, op->len, ctx->task_id, &op->err);
}

/* Pauses, then runs the loaded transfer. Returns true while the task has to wait. */
static bool panio_rc522_advance(panio_rc522_t *dev, panio_rc522_op_t *op, const panio_ctx_t *ctx) {
  if (op->err != PANIO_OK) return false;
  if (op->phase == PANIO_RC522_PAUSE) {
    op->phase = PANIO_RC522_TRANSFER;
    if (op->pause_ms != 0) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, op->pause_ms);
      return true;
    }
  }
  if (op->phase != PANIO_RC522_TRANSFER || op->len == 0) return false;
  panio_err_t status = panio_rc522_transfer(dev, op, ctx);
  return panio_i2c_retry(status, &op->phase, &op->retries, &op->err, ctx);
}

static void panio_rc522_write(panio_rc522_t *dev, panio_rc522_op_t *op, uint8_t reg,
                              uint8_t value) {
  dev->tx[0] = (uint8_t)(reg << 1) & 0x7E;
  dev->tx[1] = value;
  op->len = 2;
}

/* The bytes arrive in dev->rx[1] and up: each answers the address sent before it. */
static void panio_rc522_read(panio_rc522_t *dev, panio_rc522_op_t *op, uint8_t reg,
                             uint8_t count) {
  for (uint8_t i = 0; i < count; i++) dev->tx[i] = (uint8_t)(((reg << 1) & 0x7E) | 0x80);
  dev->tx[count] = 0;
  op->len = (uint8_t)(count + 1);
}

typedef bool (*panio_rc522_script_t)(panio_rc522_t *dev, panio_rc522_op_t *op);

/* script loads the transfer after op->step others and returns false after the last one. */
static panio_poll_t panio_rc522_run(panio_rc522_t *dev, panio_rc522_op_t *op,
                                    const panio_ctx_t *ctx, panio_rc522_script_t script) {
  if (!op->is_turn) {
    if (dev->busy) {
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
      return PANIO_POLL_PENDING;
    }
    dev->busy = op->is_turn = true;
    op->phase = PANIO_RC522_NEXT;
  }
  while (!panio_rc522_advance(dev, op, ctx)) {
    op->phase = PANIO_RC522_PAUSE;
    op->pause_ms = 0;
    op->len = 0;
    if (op->err != PANIO_OK || !script(dev, op)) {
      dev->busy = false;
      return PANIO_POLL_READY;
    }
    op->step += 1;
  }
  return PANIO_POLL_PENDING;
}

static uint8_t panio_rc522_error(panio_err_t err) {
  if (err == PANIO_ERR_INVALID) return PANIO_SYM_sensor_error;
  return err == PANIO_ERR_OVERRUN ? PANIO_SYM_overrun : PANIO_SYM_timeout;
}

/* @snippet panio_rc522_init */
static const uint8_t PANIO_RC522_INIT[][2] PANIO_PROGMEM = {
    {0x2A, 0x8D}, /* the timer starts after each transmission */
    {0x2B, 0x3E}, /* and ticks at 2 kHz */
    {0x2C, 0},    /* for 15 ms */
    {0x2D, 30},
    {0x15, 0x40}, /* 100 % ASK */
    {0x11, 0x3D}, /* CRC preset 0x6363 */
};

/* Resets the chip and waits for its oscillator. */
static bool panio_rc522_reset(panio_rc522_t *dev, panio_rc522_op_t *op) {
  if (op->step == 2) {
    panio_rc522_write(dev, op, PANIO_RC522_COMMAND, 0x0F);
    return true;
  }
  if (dev->rst == PANIO_PIN_NONE) return true;
  panio_hal_gpio_write(dev->rst, op->step == 1);
  op->pause_ms = op->step == 1 ? 50 : 10;
  return true;
}

/* PowerDown stays set while MISO is stuck high. No version is 0: MISO is stuck low. */
static bool panio_rc522_is_awake(const panio_rc522_t *dev) {
  uint8_t version = dev->rx[2];
  return !(dev->rx[1] & 0x10) && version != 0x00 && version != 0xFF;
}

static bool panio_rc522_init_script(panio_rc522_t *dev, panio_rc522_op_t *op) {
  enum { ROWS = sizeof PANIO_RC522_INIT / sizeof PANIO_RC522_INIT[0] };
  if (op->step < 3) return panio_rc522_reset(dev, op);
  if (op->step == 3) {
    op->pause_ms = 50;
    panio_rc522_read(dev, op, PANIO_RC522_COMMAND, 2);
    dev->tx[1] = PANIO_RC522_VERSION << 1 | 0x80;
    return true;
  }
  uint8_t index = (uint8_t)(op->step - 4);
  if (index == 0 && !panio_rc522_is_awake(dev)) {
    op->err = PANIO_ERR_TIMEOUT;
    return false;
  }
  if (index < ROWS) {
    const uint8_t *row = PANIO_RC522_INIT[index];
    panio_rc522_write(dev, op, PANIO_READ_U8(&row[0]), PANIO_READ_U8(&row[1]));
  } else if (index == ROWS) {
    panio_rc522_read(dev, op, PANIO_RC522_ANTENNA, 1);
  } else if (index == ROWS + 1) {
    panio_rc522_write(dev, op, PANIO_RC522_ANTENNA, dev->rx[1] | 0x03);
  } else {
    return false;
  }
  return true;
}

static panio_poll_t panio_rc522_init(panio_rc522_t *dev, panio_rc522_op_t *op,
                                     const panio_ctx_t *ctx) {
  if (panio_rc522_run(dev, op, ctx, panio_rc522_init_script) == PANIO_POLL_PENDING) {
    return PANIO_POLL_PENDING;
  }
  op->result.ok = op->err == PANIO_OK;
  if (!op->result.ok) op->result.error = panio_rc522_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_rc522_read_uid */
/* A card that an earlier read left waiting ignores the first request and answers the second. */
enum { PANIO_RC522_REQUEST = 0, PANIO_RC522_REQUEST_AGAIN, PANIO_RC522_ANTICOLLISION };
/* What the last transfer was about. */
enum {
  PANIO_RC522_SENDING = 0,
  PANIO_RC522_GOT_IRQS,
  PANIO_RC522_GOT_STATUS,
  PANIO_RC522_GOT_UID
};
/* One per ms. The chip's own timer ends an exchange after 15 ms. */
enum { PANIO_RC522_POLLS = 30 };

static const uint8_t PANIO_RC522_REQA[][2] PANIO_PROGMEM = {
    {PANIO_RC522_COMMAND, 0x00}, {PANIO_RC522_IRQS, 0x7F}, {PANIO_RC522_FIFO_LEVEL, 0x80},
    {PANIO_RC522_FIFO, 0x26},    {0x0D, 0x07}, /* 7 bits */
    {PANIO_RC522_COMMAND, 0x0C}, {0x0D, 0x87},
};
static const uint8_t PANIO_RC522_ANTICOLL[][2] PANIO_PROGMEM = {
    {PANIO_RC522_COMMAND, 0x00}, {PANIO_RC522_IRQS, 0x7F}, {PANIO_RC522_FIFO_LEVEL, 0x80},
    {PANIO_RC522_FIFO, 0x93},    {PANIO_RC522_FIFO, 0x20}, {0x0D, 0x00},
    {PANIO_RC522_COMMAND, 0x0C}, {0x0D, 0x80},
};

static bool panio_rc522_ask(panio_rc522_t *dev, panio_rc522_op_t *op, uint8_t reg, uint8_t count,
                            uint8_t stage) {
  panio_rc522_read(dev, op, reg, count);
  op->stage = stage;
  return true;
}

/* One transfer reads several registers. */
static bool panio_rc522_ask_status(panio_rc522_t *dev, panio_rc522_op_t *op) {
  panio_rc522_ask(dev, op, PANIO_RC522_ERRORS, 3, PANIO_RC522_GOT_STATUS);
  dev->tx[1] = PANIO_RC522_FIFO_LEVEL << 1 | 0x80;
  dev->tx[2] = PANIO_RC522_CONTROL << 1 | 0x80;
  return true;
}

static bool panio_rc522_poll(panio_rc522_t *dev, panio_rc522_op_t *op) {
  if (op->polls == PANIO_RC522_POLLS) {
    op->err = PANIO_ERR_TIMEOUT;
    return false;
  }
  op->polls += 1;
  op->pause_ms = 1;
  return panio_rc522_ask(dev, op, PANIO_RC522_IRQS, 1, PANIO_RC522_GOT_IRQS);
}

static bool panio_rc522_send(panio_rc522_t *dev, panio_rc522_op_t *op) {
  bool requests = op->exchange != PANIO_RC522_ANTICOLLISION;
  uint8_t rows = requests ? sizeof PANIO_RC522_REQA / 2 : sizeof PANIO_RC522_ANTICOLL / 2;
  if (op->row == rows) return panio_rc522_poll(dev, op);
  const uint8_t *row = requests ? PANIO_RC522_REQA[op->row] : PANIO_RC522_ANTICOLL[op->row];
  panio_rc522_write(dev, op, PANIO_READ_U8(&row[0]), PANIO_READ_U8(&row[1]));
  op->row += 1;
  return true;
}

static bool panio_rc522_exchange(panio_rc522_t *dev, panio_rc522_op_t *op, uint8_t exchange) {
  op->exchange = exchange;
  op->stage = PANIO_RC522_SENDING;
  op->row = 0;
  op->polls = 0;
  return panio_rc522_send(dev, op);
}

static bool panio_rc522_no_answer(panio_rc522_t *dev, panio_rc522_op_t *op) {
  bool again = op->exchange == PANIO_RC522_REQUEST;
  return again && panio_rc522_exchange(dev, op, PANIO_RC522_REQUEST_AGAIN);
}

/* The answer in rx[1] to rx[3]: ErrorReg, the bytes in the FIFO and the valid bits of the last one,
 * where 0 stands for all. */
static bool panio_rc522_answered(panio_rc522_t *dev, panio_rc522_op_t *op) {
  bool requested = op->exchange != PANIO_RC522_ANTICOLLISION;
  if (dev->rx[1] & 0xC0) { /* a FIFO write at the wrong time, or overheated with the antenna off */
    op->err = PANIO_ERR_INVALID;
    return false;
  }
  bool is_garbled = dev->rx[1] & 0x1B; /* overflow, collision, parity or protocol */
  bool is_whole = dev->rx[2] == (requested ? 2 : 5) && (dev->rx[3] & 0x07) == 0;
  if (is_garbled || !is_whole) return panio_rc522_no_answer(dev, op);
  if (requested) return panio_rc522_exchange(dev, op, PANIO_RC522_ANTICOLLISION);
  return panio_rc522_ask(dev, op, PANIO_RC522_FIFO, 5, PANIO_RC522_GOT_UID);
}

/* A cascade tag stands before the first three bytes of a longer UID. */
static void panio_rc522_store(panio_rc522_op_t *op, const uint8_t *uid) {
  if ((uid[0] ^ uid[1] ^ uid[2] ^ uid[3]) != uid[4]) return;
  bool cascades = uid[0] == 0x88;
  op->card.value.present = true;
  op->card.value.uidLen = cascades ? 3 : 4;
  op->card.value.uid0 = uid[cascades ? 1 : 0];
  op->card.value.uid1 = uid[cascades ? 2 : 1];
  op->card.value.uid2 = uid[cascades ? 3 : 2];
  op->card.value.uid3 = cascades ? 0 : uid[3];
}

static bool panio_rc522_uid_script(panio_rc522_t *dev, panio_rc522_op_t *op) {
  uint8_t value = dev->rx[1];
  switch (op->stage) {
    case PANIO_RC522_SENDING:
      return panio_rc522_send(dev, op);
    case PANIO_RC522_GOT_IRQS:
      if (value & 0x30) return panio_rc522_ask_status(dev, op); /* received or idle */
      return value & 0x01 ? panio_rc522_no_answer(dev, op) : panio_rc522_poll(dev, op);
    case PANIO_RC522_GOT_STATUS:
      return panio_rc522_answered(dev, op);
    default:
      panio_rc522_store(op, &dev->rx[1]);
      return false;
  }
}

static panio_poll_t panio_rc522_read_uid(panio_rc522_t *dev, panio_rc522_op_t *op,
                                         const panio_ctx_t *ctx) {
  if (panio_rc522_run(dev, op, ctx, panio_rc522_uid_script) == PANIO_POLL_PENDING) {
    return PANIO_POLL_PENDING;
  }
  op->card.ok = op->err == PANIO_OK;
  if (!op->card.ok) op->card.error = panio_rc522_error(op->err);
  return PANIO_POLL_READY;
}
