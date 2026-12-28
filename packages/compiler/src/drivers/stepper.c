/* @snippet panio_stepper_init */
/* The moves of a motor whose pins the HAL refuses fail, because its slot stays empty. */
static void panio_stepper_init(const panio_stepper_t *motor) {
  (void)panio_hal_stepper_configure(motor->slot, motor->step, motor->dir, motor->enable,
                                    motor->invert_dir, motor->invert_enable);
}

/* @snippet panio_stepper_enable */
static void panio_stepper_enable(const panio_stepper_t *motor) {
  panio_hal_stepper_set_enabled(motor->slot, true);
}

/* @snippet panio_stepper_disable */
static void panio_stepper_disable(const panio_stepper_t *motor) {
  panio_hal_stepper_set_enabled(motor->slot, false);
}

/* @snippet panio_stepper_position */
static int32_t panio_stepper_position(const panio_stepper_t *motor) {
  return panio_hal_stepper_position(motor->slot);
}

/* @snippet panio_stepper_set_position */
static void panio_stepper_set_position(const panio_stepper_t *motor, int32_t position) {
  panio_hal_stepper_set_position(motor->slot, position);
}

/* @snippet panio_stepper_stop */
static void panio_stepper_stop(const panio_stepper_t *motor, bool smooth) {
  panio_hal_stepper_stop(motor->slot, smooth);
}

/* @snippet panio_stepper_move */
static panio_poll_t panio_stepper_move(const panio_stepper_t *motor, panio_stepper_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (!op->started) {
    op->started = true;
    panio_err_t err = panio_hal_stepper_move_async(motor->slot, op->steps, op->max_speed,
                                                   op->acceleration, ctx->task_id, &op->err);
    if (err == PANIO_OK) return PANIO_POLL_PENDING;
    op->err = err;
  }
  op->result.ok = op->err == PANIO_OK;
  op->result.error = panio_hal_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_stepper_move_to */
/* op->steps is the target until the move starts. One that is too far away never does. */
static panio_poll_t panio_stepper_move_to(const panio_stepper_t *motor, panio_stepper_op_t *op,
                                          const panio_ctx_t *ctx) {
  if (!op->started) {
    int64_t delta = (int64_t)op->steps - (int64_t)panio_stepper_position(motor);
    if (delta <= INT32_MIN || delta > INT32_MAX) {
      op->started = true;
      op->err = PANIO_ERR_INVALID;
    } else {
      op->steps = (int32_t)delta;
    }
  }
  return panio_stepper_move(motor, op, ctx);
}
