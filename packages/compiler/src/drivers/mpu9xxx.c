/* @snippet panio_regs_i16_le */
static int16_t panio_regs_i16_le(const uint8_t *rx) {
  return (int16_t)((uint16_t)rx[1] << 8 | rx[0]);
}

/* @snippet panio_regs_run */
/* What a chip needs is a flash table of {kind, register, value} rows. */
enum {
  PANIO_REGS_END = 0,
  PANIO_REGS_EXPECT, /* a register that identifies the chip */
  PANIO_REGS_READ,   /* value: number of bytes, appended to rx */
  PANIO_REGS_WRITE,
  PANIO_REGS_WAIT,   /* register: milliseconds */
  PANIO_REGS_SELECT, /* register: address of the chip that the next rows are for, 0 for the own */
  PANIO_REGS_UNTIL   /* value: status bit that the row before has to read, once per ms */
};
typedef uint8_t panio_regs_row_t[3];
enum { PANIO_REGS_POLLS = 20 };

static panio_err_t panio_regs_transfer(const panio_regs_t *dev, panio_regs_op_t *op, uint8_t kind,
                                       uint8_t *rx, const panio_ctx_t *ctx) {
  uint8_t address = op->address == 0 ? dev->address : op->address;
  if (kind == PANIO_REGS_WRITE) {
    return panio_hal_i2c_write_async(dev->bus, address, op->tx, 2, ctx->task_id, &op->err);
  }
  bool expects = kind == PANIO_REGS_EXPECT;
  uint8_t *into = expects ? &op->id : &rx[op->filled];
  return panio_hal_i2c_write_read_async(dev->bus, address, op->tx, 1, into,
                                        expects ? 1 : op->tx[1], ctx->task_id, &op->err);
}

/* Rows without a transfer. Returns true while the task has to wait. */
static bool panio_regs_pass(panio_regs_op_t *op, uint8_t kind, const uint8_t *rx,
                            const panio_ctx_t *ctx) {
  op->step += 1;
  if (kind == PANIO_REGS_SELECT) {
    op->address = op->tx[0];
    return false;
  }
  if (kind == PANIO_REGS_WAIT) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, op->tx[0]);
    return true;
  }
  if (rx[op->filled - 1] & op->tx[1]) return false;
  op->polls += 1;
  if (op->polls == PANIO_REGS_POLLS) {
    op->err = PANIO_ERR_TIMEOUT;
    return false;
  }
  op->filled -= 1;
  op->step -= 2;
  panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
  return true;
}

/* Returns true while the task has to wait. */
static bool panio_regs_run(const panio_regs_t *dev, panio_regs_op_t *op,
                           const panio_regs_row_t *script, uint8_t *rx, const panio_ctx_t *ctx) {
  while (op->err == PANIO_OK && op->id == op->expected) {
    const uint8_t *row = script[op->step];
    uint8_t kind = PANIO_READ_U8(&row[0]);
    op->tx[0] = PANIO_READ_U8(&row[1]);
    op->tx[1] = PANIO_READ_U8(&row[2]);
    if (kind == PANIO_REGS_END) return false;
    if (kind >= PANIO_REGS_WAIT) {
      if (panio_regs_pass(op, kind, rx, ctx)) return true;
      continue;
    }
    uint8_t step = op->step;
    panio_err_t status = panio_regs_transfer(dev, op, kind, rx, ctx);
    bool waits = panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx);
    if (op->step != step) {
      if (kind == PANIO_REGS_EXPECT) op->expected = op->tx[1];
      if (kind == PANIO_REGS_READ) op->filled += op->tx[1];
    }
    if (waits) return true;
  }
  return false;
}

/* @snippet panio_regs_finish */
/* Whether the script ran to its end; if not, error says why. */
static bool panio_regs_finish(const panio_regs_op_t *op, uint8_t *error) {
  if (!op->is_turn) {
    *error = PANIO_SYM_not_initialized;
  } else if (op->err != PANIO_OK) {
    *error = panio_i2c_error(op->err);
  } else if (op->id != op->expected) {
    *error = PANIO_SYM_wrong_chip_id;
  } else {
    return true;
  }
  return false;
}

/* @snippet panio_regs_turn */
enum { PANIO_REGS_UNINIT = 0, PANIO_REGS_INITING, PANIO_REGS_READY, PANIO_REGS_READING };

/* The operations of a chip take turns, and it cannot be read before an init has succeeded: such a
 * read ends without a turn. Returns true while the task has to wait for its turn. */
static bool panio_regs_turn(panio_regs_t *dev, panio_regs_op_t *op, uint8_t state,
                            const panio_ctx_t *ctx) {
  if (op->is_turn) return false;
  if (dev->state == PANIO_REGS_INITING || dev->state == PANIO_REGS_READING) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return true;
  }
  if (dev->state == PANIO_REGS_UNINIT && state == PANIO_REGS_READING) return false;
  dev->state = state;
  op->is_turn = true;
  return false;
}

/* @snippet panio_regs_init */
static panio_poll_t panio_regs_init(panio_regs_t *dev, panio_regs_init_op_t *op,
                                    const panio_regs_row_t *script, uint8_t *rx,
                                    const panio_ctx_t *ctx) {
  if (panio_regs_turn(dev, &op->io, PANIO_REGS_INITING, ctx)) return PANIO_POLL_PENDING;
  if (panio_regs_run(dev, &op->io, script, rx, ctx)) return PANIO_POLL_PENDING;
  op->result.ok = panio_regs_finish(&op->io, &op->result.error);
  dev->state = op->result.ok ? PANIO_REGS_READY : PANIO_REGS_UNINIT;
  return PANIO_POLL_READY;
}

/* @snippet panio_regs_read */
static panio_poll_t panio_regs_read(panio_regs_t *dev, panio_regs_op_t *op,
                                    const panio_regs_row_t *script, uint8_t *rx,
                                    const panio_ctx_t *ctx) {
  if (panio_regs_turn(dev, op, PANIO_REGS_READING, ctx)) return PANIO_POLL_PENDING;
  if (!op->is_turn) return PANIO_POLL_READY;
  if (panio_regs_run(dev, op, script, rx, ctx)) return PANIO_POLL_PENDING;
  dev->state = PANIO_REGS_READY;
  return PANIO_POLL_READY;
}

/* @snippet PANIO_MPU9XXX_WAKE */
/* Clock from the gyro's PLL, 50 ms for the gyro to start, then 250 degrees/s and 2 g full scale. */
#define PANIO_MPU9XXX_WAKE(who_am_i)                                        \
  {PANIO_REGS_EXPECT, 0x75, who_am_i}, {PANIO_REGS_WRITE, 0x6B, 0x01},      \
      {PANIO_REGS_WAIT, 50, 0}, {PANIO_REGS_WRITE, 0x1B, 0x00},             \
      {PANIO_REGS_WRITE, 0x1C, 0x00}

/* @snippet PANIO_AK8963_WAKE */
/* BYPASS_EN puts the magnetometer on the bus. It changes modes in power-down only, 100 us after
 * entering it: first to its fuse ROM, which adjusts the sensitivity, then to 16 bits at 100 Hz. */
#define PANIO_AK8963_WAKE                                                   \
  {PANIO_REGS_WRITE, 0x37, 0x02}, {PANIO_REGS_SELECT, 0x0C, 0},             \
      {PANIO_REGS_EXPECT, 0x00, 0x48}, {PANIO_REGS_WRITE, 0x0A, 0x00},      \
      {PANIO_REGS_WAIT, 2, 0}, {PANIO_REGS_WRITE, 0x0A, 0x0F},              \
      {PANIO_REGS_READ, 0x10, 3}, {PANIO_REGS_WRITE, 0x0A, 0x00},           \
      {PANIO_REGS_WAIT, 2, 0}, {PANIO_REGS_WRITE, 0x0A, 0x16}

/* @snippet panio_mpu6500_init */
static const panio_regs_row_t PANIO_MPU6500_INIT[] PANIO_PROGMEM = {
    PANIO_MPU9XXX_WAKE(0x70), {PANIO_REGS_END}};

static panio_poll_t panio_mpu6500_init(panio_regs_t *dev, panio_regs_init_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_regs_init(dev, op, PANIO_MPU6500_INIT, NULL, ctx);
}

/* @snippet panio_mpu6886_init */
static const panio_regs_row_t PANIO_MPU6886_INIT[] PANIO_PROGMEM = {
    PANIO_MPU9XXX_WAKE(0x19), {PANIO_REGS_END}};

static panio_poll_t panio_mpu6886_init(panio_regs_t *dev, panio_regs_init_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_regs_init(dev, op, PANIO_MPU6886_INIT, NULL, ctx);
}

/* @snippet panio_mpu9250_init */
static const panio_regs_row_t PANIO_MPU9250_INIT[] PANIO_PROGMEM = {
    PANIO_MPU9XXX_WAKE(0x71), PANIO_AK8963_WAKE, {PANIO_REGS_END}};

static panio_poll_t panio_mpu9250_init(panio_mpu9axis_t *dev, panio_regs_init_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_regs_init(&dev->regs, op, PANIO_MPU9250_INIT, dev->adjustment, ctx);
}

/* @snippet panio_mpu9255_init */
static const panio_regs_row_t PANIO_MPU9255_INIT[] PANIO_PROGMEM = {
    PANIO_MPU9XXX_WAKE(0x73), PANIO_AK8963_WAKE, {PANIO_REGS_END}};

static panio_poll_t panio_mpu9255_init(panio_mpu9axis_t *dev, panio_regs_init_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_regs_init(&dev->regs, op, PANIO_MPU9255_INIT, dev->adjustment, ctx);
}

/* @snippet panio_mpu9xxx_word */
static float panio_mpu9xxx_word(const uint8_t *rx, uint8_t index) {
  return (float)(int16_t)panio_i2c_word(&rx[2 * index]);
}

/* @snippet PANIO_MPU9XXX_MOTION */
/* Fills what 6-axis and 9-axis readings share. The chips differ in how they encode temperature. */
#define PANIO_MPU9XXX_MOTION(value, rx, divisor, offset)               \
  do {                                                                 \
    (value).ax = panio_mpu9xxx_word(rx, 0) / 16384.0f;                 \
    (value).ay = panio_mpu9xxx_word(rx, 1) / 16384.0f;                 \
    (value).az = panio_mpu9xxx_word(rx, 2) / 16384.0f;                 \
    (value).tempC = panio_mpu9xxx_word(rx, 3) / (divisor) + (offset);  \
    (value).gx = panio_mpu9xxx_word(rx, 4) / 131.0f;                   \
    (value).gy = panio_mpu9xxx_word(rx, 5) / 131.0f;                   \
    (value).gz = panio_mpu9xxx_word(rx, 6) / 131.0f;                   \
  } while (0)

/* @snippet panio_mpu6axis_read */
static panio_poll_t panio_mpu6axis_read(panio_regs_t *dev, panio_mpu6axis_op_t *op, float divisor,
                                        float offset, const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {{PANIO_REGS_READ, 0x3B, 14},
                                                          {PANIO_REGS_END}};
  if (panio_regs_read(dev, &op->io, script, op->rx, ctx) == PANIO_POLL_PENDING) {
    return PANIO_POLL_PENDING;
  }
  op->reading.ok = panio_regs_finish(&op->io, &op->reading.error);
  if (op->reading.ok) PANIO_MPU9XXX_MOTION(op->reading.value, op->rx, divisor, offset);
  return PANIO_POLL_READY;
}

/* @snippet panio_mpu6500_read */
static panio_poll_t panio_mpu6500_read(panio_regs_t *dev, panio_mpu6axis_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_mpu6axis_read(dev, op, 333.87f, 21.0f, ctx);
}

/* @snippet panio_mpu6886_read */
static panio_poll_t panio_mpu6886_read(panio_regs_t *dev, panio_mpu6axis_op_t *op,
                                       const panio_ctx_t *ctx) {
  return panio_mpu6axis_read(dev, op, 326.8f, 25.0f, ctx);
}

/* @snippet panio_mpu9250_read */
enum { PANIO_AK8963_ST2 = 7, PANIO_AK8963_HOFL = 0x08, PANIO_AK8963_BYTES = 8 };

/* In uT. The datasheet's adjustment 1 + (ASA - 128) / 256 is (ASA + 128) / 256. */
static float panio_ak8963_field(const panio_mpu9axis_t *dev, const uint8_t *rx, uint8_t axis) {
  float adjustment = (float)(dev->adjustment[axis] + 128) / 256.0f;
  return panio_regs_i16_le(&rx[1 + 2 * axis]) * 0.15f * adjustment;
}

/* Also reads the MPU9255. rx starts with ST1, the magnetometer's data and ST2, which releases it
 * for the next sample. */
static panio_poll_t panio_mpu9250_read(panio_mpu9axis_t *dev, panio_mpu9axis_op_t *op,
                                       const panio_ctx_t *ctx) {
  static const panio_regs_row_t script[] PANIO_PROGMEM = {
      {PANIO_REGS_SELECT, 0x0C, 0}, {PANIO_REGS_READ, 0x02, 1}, {PANIO_REGS_UNTIL, 0, 0x01},
      {PANIO_REGS_READ, 0x03, 7},   {PANIO_REGS_SELECT, 0, 0},  {PANIO_REGS_READ, 0x3B, 14},
      {PANIO_REGS_END}};
  if (panio_regs_read(&dev->regs, &op->io, script, op->rx, ctx) == PANIO_POLL_PENDING) {
    return PANIO_POLL_PENDING;
  }
  op->reading.ok = panio_regs_finish(&op->io, &op->reading.error);
  if (!op->reading.ok) return PANIO_POLL_READY;
  if (op->rx[PANIO_AK8963_ST2] & PANIO_AK8963_HOFL) {
    op->reading.ok = false;
    op->reading.error = PANIO_SYM_sensor_error;
    return PANIO_POLL_READY;
  }
  const uint8_t *motion = &op->rx[PANIO_AK8963_BYTES];
  PANIO_MPU9XXX_MOTION(op->reading.value, motion, 333.87f, 21.0f);
  op->reading.value.mx = panio_ak8963_field(dev, op->rx, 0);
  op->reading.value.my = panio_ak8963_field(dev, op->rx, 1);
  op->reading.value.mz = panio_ak8963_field(dev, op->rx, 2);
  return PANIO_POLL_READY;
}
