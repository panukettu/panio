/* @snippet panio_sd_waits */
/* Tasks take turns: each operation waits until the one before it has been picked up. One whose
 * texts did not fit already has an error and never reaches the card. */
static panio_err_t panio_sd_turn(const panio_sd_t *sd, const panio_sd_call_t *call) {
  if (call->err != PANIO_SD_OK_ERR) return PANIO_ERR_INVALID;
  return sd->busy ? PANIO_ERR_BUSY : PANIO_OK;
}

/* Whether the task has to come back, for its turn or for the completion that err started. */
static bool panio_sd_waits(panio_sd_t *sd, panio_sd_call_t *call, panio_err_t err,
                           const panio_ctx_t *ctx) {
  if (err == PANIO_ERR_BUSY) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 1);
    return true;
  }
  if (err == PANIO_OK) {
    call->started = true;
    sd->busy = true;
  } else if (call->err == PANIO_SD_OK_ERR) {
    call->err = err == PANIO_ERR_INVALID ? PANIO_SD_INVALID : PANIO_SD_IO_ERROR;
  }
  return call->started;
}

/* @snippet panio_sd_finish */
/* Returns whether the operation has succeeded, and why not in error. */
static bool panio_sd_finish(panio_sd_t *sd, const panio_sd_call_t *call, uint8_t *error) {
  if (call->started) sd->busy = false;
  switch (call->err) {
    case PANIO_SD_OK_ERR:
      return true;
    case PANIO_SD_NO_CARD:
      *error = PANIO_SYM_no_card;
      return false;
    case PANIO_SD_NOT_MOUNTED:
      *error = PANIO_SYM_not_mounted;
      return false;
    case PANIO_SD_NOT_FOUND:
      *error = PANIO_SYM_not_found;
      return false;
    case PANIO_SD_EXISTS:
      *error = PANIO_SYM_exists;
      return false;
    case PANIO_SD_NO_SPACE:
      *error = PANIO_SYM_no_space;
      return false;
    case PANIO_SD_BUFFER_OVERFLOW:
      *error = PANIO_SYM_buffer_overflow;
      return false;
    case PANIO_SD_INVALID:
      *error = PANIO_SYM_invalid;
      return false;
    default:
      *error = PANIO_SYM_io_error;
      return false;
  }
}

/* @snippet panio_sd_mount */
static panio_poll_t panio_sd_mount(panio_sd_t *sd, panio_sd_op_t *op, const panio_ctx_t *ctx) {
  if (!op->call.started) {
    panio_err_t err = panio_sd_turn(sd, &op->call);
    if (err == PANIO_OK) {
      err = panio_hal_sd_mount_async(&sd->cfg, ctx->task_id, &op->call.err);
    }
    if (panio_sd_waits(sd, &op->call, err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_sd_finish(sd, &op->call, &op->result.error);
  return PANIO_POLL_READY;
}

/* @snippet panio_sd_remove */
static panio_poll_t panio_sd_remove(panio_sd_t *sd, panio_sd_op_t *op, const panio_ctx_t *ctx) {
  if (!op->call.started) {
    panio_err_t err = panio_sd_turn(sd, &op->call);
    if (err == PANIO_OK) {
      err = panio_hal_sd_remove_async(op->call.path, ctx->task_id, &op->call.err);
    }
    if (panio_sd_waits(sd, &op->call, err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_sd_finish(sd, &op->call, &op->result.error);
  return PANIO_POLL_READY;
}

/* @snippet panio_sd_mkdir */
static panio_poll_t panio_sd_mkdir(panio_sd_t *sd, panio_sd_op_t *op, const panio_ctx_t *ctx) {
  if (!op->call.started) {
    panio_err_t err = panio_sd_turn(sd, &op->call);
    if (err == PANIO_OK) {
      err = panio_hal_sd_mkdir_async(op->call.path, ctx->task_id, &op->call.err);
    }
    if (panio_sd_waits(sd, &op->call, err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_sd_finish(sd, &op->call, &op->result.error);
  return PANIO_POLL_READY;
}

/* @snippet panio_sd_stat */
static panio_poll_t panio_sd_stat(panio_sd_t *sd, panio_sd_stat_op_t *op, const panio_ctx_t *ctx) {
  if (!op->call.started) {
    panio_err_t err = panio_sd_turn(sd, &op->call);
    if (err == PANIO_OK) {
      err = panio_hal_sd_stat_async(op->call.path, &op->result.value.size, &op->result.value.isDir,
                                    ctx->task_id, &op->call.err);
    }
    if (panio_sd_waits(sd, &op->call, err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_sd_finish(sd, &op->call, &op->result.error);
  return PANIO_POLL_READY;
}

/* @snippet panio_sd_read */
static panio_poll_t panio_sd_read(panio_sd_t *sd, panio_sd_read_op_t *op, const panio_ctx_t *ctx) {
  if (!op->call.started) {
    panio_err_t err = panio_sd_turn(sd, &op->call);
    if (err == PANIO_OK) {
      err = panio_hal_sd_read_async(op->call.path, op->offset, op->data, op->cap, &op->len,
                                    ctx->task_id, &op->call.err);
    }
    if (panio_sd_waits(sd, &op->call, err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_sd_finish(sd, &op->call, &op->result.error);
  op->result.value = (uint32_t)op->len;
  return PANIO_POLL_READY;
}

/* @snippet panio_sd_read_text */
/* Asks for one byte more than fits, which only a file that is too long has. The NUL takes its
 * place. The generated code takes the text out of the device. */
static panio_poll_t panio_sd_read_text(panio_sd_t *sd, panio_sd_text_op_t *op,
                                       const panio_ctx_t *ctx) {
  if (!op->call.started) {
    panio_err_t err = panio_sd_turn(sd, &op->call);
    if (err == PANIO_OK) {
      err = panio_hal_sd_read_async(op->call.path, 0, (uint8_t *)sd->text, op->cap + 1u, &op->len,
                                    ctx->task_id, &op->call.err);
    }
    if (panio_sd_waits(sd, &op->call, err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_sd_finish(sd, &op->call, &op->result.error);
  if (op->result.ok &&
      (op->len > op->cap || !panio_utf8_repair(sd->text, (uint16_t)op->len, op->cap))) {
    op->result.ok = false;
    op->result.error = PANIO_SYM_buffer_overflow;
  }
  return PANIO_POLL_READY;
}

/* @snippet panio_sd_write */
static panio_poll_t panio_sd_write(panio_sd_t *sd, panio_sd_write_op_t *op,
                                   const panio_ctx_t *ctx) {
  if (!op->call.started) {
    panio_err_t err = panio_sd_turn(sd, &op->call);
    if (err == PANIO_OK) {
      err = panio_hal_sd_write_async(op->call.path, op->data, op->len, op->append, ctx->task_id,
                                     &op->call.err);
    }
    if (panio_sd_waits(sd, &op->call, err, ctx)) return PANIO_POLL_PENDING;
  }
  op->result.ok = panio_sd_finish(sd, &op->call, &op->result.error);
  return PANIO_POLL_READY;
}
