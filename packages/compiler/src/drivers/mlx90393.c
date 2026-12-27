/* @snippet panio_mlx90393_read */
/* The first read resets and configures the chip. Each _WAIT follows a command. */
enum {
  PANIO_MLX90393_START = 0,
  PANIO_MLX90393_EXIT,
  PANIO_MLX90393_EXIT_WAIT,
  PANIO_MLX90393_RESET,
  PANIO_MLX90393_RESET_WAIT,
  PANIO_MLX90393_CONFIG,
  PANIO_MLX90393_MEASURE,
  PANIO_MLX90393_MEASURE_WAIT,
  PANIO_MLX90393_FETCH,
  PANIO_MLX90393_DONE
};
enum { PANIO_MLX90393_ERROR = 0x10 };

/* The reset selects the gain that panio_mlx90393_decode expects. It also selects the fastest filter
 * and oversampling, which do not work with the default hall plate spinning. */
static const uint8_t PANIO_MLX90393_CONFIGURE[] PANIO_PROGMEM = {
    0x60, 0x00, 0x0A, /* 16 lowest bits, DIG_FILT 2, OSR 2: 5.3 ms per measurement */
    0x02 << 2,
};

static panio_err_t panio_mlx90393_transfer(const panio_mlx90393_t *dev, panio_mlx90393_op_t *op,
                                           const panio_ctx_t *ctx) {
  uint8_t len = 1;
  switch (op->step) {
    case PANIO_MLX90393_EXIT:
      op->tx[0] = 0x80;
      break;
    case PANIO_MLX90393_RESET:
      op->tx[0] = 0xF0;
      break;
    case PANIO_MLX90393_CONFIG:
      len = sizeof PANIO_MLX90393_CONFIGURE;
      for (uint8_t i = 0; i < len; i++) op->tx[i] = PANIO_READ_U8(&PANIO_MLX90393_CONFIGURE[i]);
      break;
    case PANIO_MLX90393_MEASURE:
      op->tx[0] = 0x3F; /* the low bits select Z, Y, X and the temperature */
      break;
    default:
      op->tx[0] = 0x4F;
      return panio_hal_i2c_write_read_async(dev->bus, dev->address, op->tx, 1, op->rx,
                                            sizeof op->rx, ctx->task_id, &op->err);
  }
  return panio_hal_i2c_write_async(dev->bus, dev->address, op->tx, len, ctx->task_id, &op->err);
}

/* Returns the milliseconds to wait before the next transfer. */
static uint8_t panio_mlx90393_wait(const panio_mlx90393_t *dev, panio_mlx90393_op_t *op) {
  if (op->step == PANIO_MLX90393_START) return dev->busy;
  if (op->err != PANIO_OK) return 0;
  switch (op->step) {
    case PANIO_MLX90393_EXIT_WAIT:
      op->step += 1;
      return 2;
    case PANIO_MLX90393_RESET_WAIT:
      op->step += 1;
      return 3;
    case PANIO_MLX90393_MEASURE_WAIT:
      op->step += 1;
      return 10;
    default:
      return 0;
  }
}

/* A status byte, the temperature and the three axes. */
static void panio_mlx90393_decode(panio_mlx90393_op_t *op) {
  const uint8_t *rx = op->rx;
  op->result.value.tempC = (panio_i2c_word(&rx[1]) - 46244.0f) / 45.2f + 25.0f;
  op->result.value.xUt = (int16_t)panio_i2c_word(&rx[3]) * 0.150f;
  op->result.value.yUt = (int16_t)panio_i2c_word(&rx[5]) * 0.150f;
  op->result.value.zUt = (int16_t)panio_i2c_word(&rx[7]) * 0.242f;
}

static panio_poll_t panio_mlx90393_read(panio_mlx90393_t *dev, panio_mlx90393_op_t *op,
                                        const panio_ctx_t *ctx) {
  uint8_t wait = panio_mlx90393_wait(dev, op);
  if (wait != 0) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, wait);
    return PANIO_POLL_PENDING;
  }
  if (op->step == PANIO_MLX90393_START) {
    dev->busy = true;
    op->step = dev->ready ? PANIO_MLX90393_MEASURE : PANIO_MLX90393_EXIT;
  }
  if (op->err == PANIO_OK && op->step < PANIO_MLX90393_DONE) {
    panio_err_t status = panio_mlx90393_transfer(dev, op, ctx);
    if (panio_i2c_retry(status, &op->step, &op->retries, &op->err, ctx)) return PANIO_POLL_PENDING;
  }
  dev->busy = false;
  dev->ready = op->err == PANIO_OK && !(op->rx[0] & PANIO_MLX90393_ERROR);
  op->result.ok = dev->ready;
  if (op->err != PANIO_OK) {
    op->result.error = panio_i2c_error(op->err);
  } else if (!op->result.ok) {
    op->result.error = PANIO_SYM_sensor_error;
  } else {
    panio_mlx90393_decode(op);
  }
  return PANIO_POLL_READY;
}
