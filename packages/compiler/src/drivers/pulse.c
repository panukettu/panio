/* @snippet panio_pulse_waits */
/* The HAL wakes the task once for a call that it takes, and never for one that it refuses. */
static bool panio_pulse_waits(panio_pulse_call_t *call, panio_err_t status) {
  call->started = true;
  if (status != PANIO_OK) call->err = status;
  return status == PANIO_OK;
}

/* @snippet panio_pulse_finish */
static bool panio_pulse_finish(const panio_pulse_call_t *call, uint8_t *error) {
  *error = panio_hal_error(call->err);
  return call->err == PANIO_OK;
}

/* @snippet panio_pulse_tx */
static panio_poll_t panio_pulse_tx(const panio_pulse_pin_t *dev, panio_pulse_tx_op_t *op,
                                   const panio_ctx_t *ctx) {
  if (!op->call.started &&
      panio_pulse_waits(&op->call, panio_hal_pulse_tx_async(dev->pin, dev->tick_hz, dev->carrier_hz,
                                                            dev->idle_level, op->tx, op->tx_len,
                                                            ctx->task_id, &op->call.err))) {
    return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_pulse_finish(&op->call, &op->result.error);
  return PANIO_POLL_READY;
}

/* @snippet panio_pulse_rx */
static panio_err_t panio_pulse_listen(const panio_pulse_pin_t *dev, panio_pulse_rx_op_t *op,
                                      uint8_t task_id) {
  if (op->tx == NULL) {
    return panio_hal_pulse_rx_async(dev->pin, dev->tick_hz, op->idle_level, op->idle_ticks,
                                    op->timeout_ms, op->data, op->cap, &op->len, task_id,
                                    &op->call.err);
  }
  return panio_hal_pulse_tx_rx_async(dev->pin, dev->tick_hz, op->idle_level, op->tx, op->tx_len,
                                     op->idle_ticks, op->timeout_ms, op->data, op->cap, &op->len,
                                     task_id, &op->call.err);
}

static panio_poll_t panio_pulse_rx(const panio_pulse_pin_t *dev, panio_pulse_rx_op_t *op,
                                   const panio_ctx_t *ctx) {
  if (!op->call.started &&
      panio_pulse_waits(&op->call, panio_pulse_listen(dev, op, ctx->task_id))) {
    return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_pulse_finish(&op->call, &op->result.error);
  op->result.value = op->len;
  return PANIO_POLL_READY;
}

/* @snippet panio_line_tx */
/* The protocols other than DShot count in microseconds. */
static bool panio_line_tx(uint8_t pin, uint32_t carrier_hz, bool idle_level, const uint16_t *words,
                          size_t count, panio_pulse_call_t *call, const panio_ctx_t *ctx) {
  return panio_pulse_waits(
      call, panio_hal_pulse_tx_async(pin, 1000000u, carrier_hz, idle_level, words, (uint16_t)count,
                                     ctx->task_id, &call->err));
}

/* @snippet panio_line_ask */
/* Pulls the line low for a while and records the answer behind the first word. */
static bool panio_line_ask(uint8_t pin, uint16_t *words, uint16_t cap, uint16_t low_us,
                           uint16_t idle_us, uint32_t timeout_ms, panio_pulse_call_t *call,
                           const panio_ctx_t *ctx) {
  words[0] = PANIO_PULSE(0, low_us);
  return panio_pulse_waits(
      call, panio_hal_pulse_tx_rx_async(pin, 1000000u, true, words, 1, idle_us, timeout_ms,
                                        words + 1, cap, &call->count, ctx->task_id, &call->err));
}

/* @snippet panio_dshot_send */
#define PANIO_DSHOT_HZ 10000000u

static panio_poll_t panio_dshot_send(const panio_dshot_t *esc, panio_dshot_op_t *op,
                                     const panio_ctx_t *ctx) {
  if (!op->call.started) {
    uint16_t frame = panio_dshot_pack(op->throttle, op->telemetry, false);
    size_t count = panio_dshot_encode(frame, PANIO_DSHOT_HZ, esc->rate_hz, false, op->words,
                                      PANIO_DSHOT_PULSES);
    panio_err_t status =
        panio_hal_pulse_tx_async(esc->pin, PANIO_DSHOT_HZ, 0, false, op->words, (uint16_t)count,
                                 ctx->task_id, &op->call.err);
    if (panio_pulse_waits(&op->call, status)) return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_pulse_finish(&op->call, &op->result.error);
  return PANIO_POLL_READY;
}

/* @snippet panio_dshot_ask */
static panio_poll_t panio_dshot_ask(const panio_dshot_t *esc, panio_dshot_reply_op_t *op,
                                    const panio_ctx_t *ctx) {
  const uint32_t hz = 10000000u;
  if (!op->call.started) {
    uint16_t frame = panio_dshot_pack(op->throttle, false, true);
    size_t count =
        panio_dshot_encode(frame, hz, esc->rate_hz, true, op->words, PANIO_DSHOT_PULSES);
    panio_err_t status = panio_hal_pulse_tx_rx_async(
        esc->pin, hz, true, op->words, (uint16_t)count, 500, 2, op->reply,
        sizeof op->reply / sizeof *op->reply, &op->call.count, ctx->task_id, &op->call.err);
    if (panio_pulse_waits(&op->call, status)) return PANIO_POLL_PENDING;
  }
  if (op->call.err == PANIO_OK && !panio_dshot_decode_gcr(op->reply, op->call.count, hz,
                                                          esc->rate_hz, NULL, &op->result.value)) {
    op->call.err = PANIO_ERR_FRAMING;
  }
  op->result.ok = panio_pulse_finish(&op->call, &op->result.error);
  return PANIO_POLL_READY;
}

/* @snippet panio_ir_send */
static panio_poll_t panio_ir_send(const panio_pulse_line_t *dev, panio_ir_send_op_t *op,
                                  const panio_ctx_t *ctx) {
  if (!op->call.started) {
    size_t count = panio_ir_nec_encode(op->address, op->command, op->extended, op->words,
                                       PANIO_IR_NEC_PULSES);
    if (panio_line_tx(dev->pin, 38000, false, op->words, count, &op->call, ctx)) {
      return PANIO_POLL_PENDING;
    }
  }
  op->result.ok = panio_pulse_finish(&op->call, &op->result.error);
  return PANIO_POLL_READY;
}

/* @snippet panio_ir_receive */
static panio_poll_t panio_ir_receive(const panio_pulse_line_t *dev, panio_ir_receive_op_t *op,
                                     const panio_ctx_t *ctx) {
  panio_pulse_call_t *call = &op->call;
  if (!call->started &&
      panio_pulse_waits(call, panio_hal_pulse_rx_async(dev->pin, 1000000u, true, 12000,
                                                       op->timeout_ms, op->words,
                                                       sizeof op->words / sizeof *op->words,
                                                       &call->count, ctx->task_id, &call->err))) {
    return PANIO_POLL_PENDING;
  }
  panio_ir_nec_t frame = {0};
  if (call->err == PANIO_OK && !panio_ir_nec_decode(op->words, call->count, 1000000u, &frame)) {
    call->err = PANIO_ERR_FRAMING;
  }
  op->result.ok = panio_pulse_finish(call, &op->result.error);
  op->result.value.address = frame.address;
  op->result.value.command = frame.command;
  op->result.value.extended = frame.extended;
  op->result.value.repeat = frame.repeat;
  return PANIO_POLL_READY;
}

/* @snippet panio_dht11_read */
static panio_poll_t panio_dht11_read(const panio_pulse_line_t *dev, panio_dht11_op_t *op,
                                     const panio_ctx_t *ctx) {
  if (!op->call.started && panio_line_ask(dev->pin, op->words, 87, 18000, 150, 10, &op->call, ctx)) {
    return PANIO_POLL_PENDING;
  }
  panio_dht11_t reading = {0};
  if (op->call.err == PANIO_OK &&
      !panio_dht11_decode(op->words + 1, op->call.count, 1000000u, &reading)) {
    op->call.err = PANIO_ERR_FRAMING;
  }
  op->result.ok = panio_pulse_finish(&op->call, &op->result.error);
  op->result.value.humidity = (float)reading.humidity_tenths / 10.0f;
  op->result.value.tempC = (float)reading.temperature_tenths / 10.0f;
  return PANIO_POLL_READY;
}

/* @snippet panio_ds18b20_read */
/* Two rounds of a reset and a command, with the conversion in between, and then 72 bits. */
enum {
  PANIO_DS18B20_RESET,
  PANIO_DS18B20_CONVERT,
  PANIO_DS18B20_WAIT,
  PANIO_DS18B20_RESET_AGAIN,
  PANIO_DS18B20_READ,
  PANIO_DS18B20_BITS,
  PANIO_DS18B20_DONE = PANIO_DS18B20_BITS + 72
};

/* Skip ROM and a command, in slots of 70 us. */
static size_t panio_onewire_command(uint16_t *words, uint8_t command) {
  uint16_t bits = (uint16_t)(0xCCu | (uint16_t)command << 8);
  for (uint8_t i = 0; i < 16; i++) {
    uint16_t low = (bits >> i & 1u) != 0 ? 6 : 60;
    words[2 * i] = PANIO_PULSE(0, low);
    words[2 * i + 1] = PANIO_PULSE(1, 70 - low);
  }
  return 32;
}

/* How long the chip holds the line, which can still rise from our own pulse at first. */
static uint16_t panio_onewire_low(const uint16_t *words, uint16_t count) {
  uint16_t at = 0;
  if (count >= 2 && !PANIO_PULSE_LEVEL(words[0]) && PANIO_PULSE_TICKS(words[0]) < 15 &&
      PANIO_PULSE_LEVEL(words[1])) {
    at = 2;
  }
  if (at < count && PANIO_PULSE_LEVEL(words[at])) at++;
  return at < count && !PANIO_PULSE_LEVEL(words[at]) ? PANIO_PULSE_TICKS(words[at]) : 0;
}

static bool panio_ds18b20_step(const panio_pulse_line_t *dev, panio_ds18b20_op_t *op,
                               const panio_ctx_t *ctx) {
  size_t count;
  switch (op->step) {
    case PANIO_DS18B20_RESET:
    case PANIO_DS18B20_RESET_AGAIN:
      return panio_line_ask(dev->pin, op->words, 5, 480, 480, 2, &op->call, ctx);
    case PANIO_DS18B20_CONVERT:
    case PANIO_DS18B20_READ:
      count = panio_onewire_command(op->words, op->step == PANIO_DS18B20_READ ? 0xBE : 0x44);
      return panio_line_tx(dev->pin, 0, true, op->words, count, &op->call, ctx);
    case PANIO_DS18B20_WAIT:
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 750);
      return true;
    default:
      return panio_line_ask(dev->pin, op->words, 5, 5, 70, 1, &op->call, ctx);
  }
}

/* A chip that leaves the line alone after our pulse sends a 1. */
static void panio_ds18b20_take_bit(panio_ds18b20_op_t *op) {
  uint8_t bit = (uint8_t)(op->step - PANIO_DS18B20_BITS);
  bool is_quiet = op->call.err == PANIO_ERR_TIMEOUT;
  if (is_quiet) op->call.err = PANIO_OK;
  if (is_quiet || panio_onewire_low(op->words + 1, op->call.count) < 10) {
    op->scratchpad[bit / 8] |= (uint8_t)(1u << bit % 8);
  }
}

static void panio_ds18b20_take(panio_ds18b20_op_t *op) {
  bool is_reset = op->step == PANIO_DS18B20_RESET || op->step == PANIO_DS18B20_RESET_AGAIN;
  if (op->step >= PANIO_DS18B20_BITS) panio_ds18b20_take_bit(op);
  if (is_reset && op->call.err == PANIO_OK) {
    uint16_t low = panio_onewire_low(op->words + 1, op->call.count);
    if (low < 60 || low > 240) op->call.err = PANIO_ERR_NACK;
  }
}

static panio_poll_t panio_ds18b20_read(const panio_pulse_line_t *dev, panio_ds18b20_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (op->call.started) {
    panio_ds18b20_take(op);
    op->step++;
  }
  if (op->call.err == PANIO_OK && op->step < PANIO_DS18B20_DONE &&
      panio_ds18b20_step(dev, op, ctx)) {
    return PANIO_POLL_PENDING;
  }
  int32_t millis = 0;
  if (op->call.err == PANIO_OK && !panio_ds18b20_parse_scratchpad(op->scratchpad, &millis)) {
    op->call.err = PANIO_ERR_FRAMING;
  }
  op->result.ok = panio_pulse_finish(&op->call, &op->result.error);
  op->result.value = (float)millis / 1000.0f;
  return PANIO_POLL_READY;
}

/* @snippet panio_ook_send */
static panio_poll_t panio_ook_send(const panio_ook_t *dev, panio_ook_send_op_t *op,
                                   const panio_ctx_t *ctx) {
  if (!op->call.started) {
    size_t count = panio_ook_encode(op->code, op->bits, dev->short_us, dev->long_us,
                                    dev->sync_low_us, op->words,
                                    sizeof op->words / sizeof *op->words);
    if (count == 0) {
      op->call.err = PANIO_ERR_INVALID;
    } else if (panio_line_tx(dev->pin, 0, false, op->words, count, &op->call, ctx)) {
      return PANIO_POLL_PENDING;
    }
  }
  op->result.ok = panio_pulse_finish(&op->call, &op->result.error);
  return PANIO_POLL_READY;
}

/* @snippet panio_ook_receive */
static panio_err_t panio_ook_listen(const panio_ook_t *dev, panio_ook_receive_op_t *op,
                                    uint8_t task_id) {
  if (op->bits < 1 || op->bits > 32) return PANIO_ERR_INVALID;
  uint32_t idle_us = 2u * dev->long_us;
  return panio_hal_pulse_rx_async(dev->pin, 1000000u, false,
                                  (uint16_t)(idle_us < 0x7FFF ? idle_us : 0x7FFF), op->timeout_ms,
                                  op->words, (uint16_t)(2 * op->bits + 4), &op->call.count, task_id,
                                  &op->call.err);
}

static panio_poll_t panio_ook_receive(const panio_ook_t *dev, panio_ook_receive_op_t *op,
                                      const panio_ctx_t *ctx) {
  if (!op->call.started &&
      panio_pulse_waits(&op->call, panio_ook_listen(dev, op, ctx->task_id))) {
    return PANIO_POLL_PENDING;
  }
  if (op->call.err == PANIO_OK &&
      !panio_ook_decode(op->words, op->call.count, 1000000u, dev->short_us, dev->long_us, op->bits,
                        &op->result.value)) {
    op->call.err = PANIO_ERR_FRAMING;
  }
  op->result.ok = panio_pulse_finish(&op->call, &op->result.error);
  return PANIO_POLL_READY;
}
