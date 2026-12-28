/* @snippet panio_audio_open */
static bool panio_audio_open(panio_audio_t *audio, uint8_t *error) {
  panio_err_t err =
      audio->is_open ? PANIO_ERR_BUSY : panio_hal_audio_open(audio->slot, &audio->cfg);
  if (err == PANIO_OK) audio->is_open = true;
  *error = panio_hal_error(err);
  return err == PANIO_OK;
}

/* @snippet panio_audio_close */
static void panio_audio_close(panio_audio_t *audio) {
  if (audio->is_open) panio_hal_audio_close(audio->slot);
  audio->is_open = false;
}

/* @snippet panio_audio_finish */
static panio_poll_t panio_audio_finish(panio_audio_op_t *op, panio_err_t status) {
  if (!op->started) {
    op->started = true;
    if (status == PANIO_OK) return PANIO_POLL_PENDING;
    op->err = status;
  }
  op->result.ok = op->err == PANIO_OK;
  op->result.error = panio_hal_error(op->err);
  return PANIO_POLL_READY;
}

/* @snippet panio_audio_read */
static panio_poll_t panio_audio_read(const panio_audio_t *audio, panio_audio_op_t *op,
                                     const panio_ctx_t *ctx) {
  panio_err_t status = PANIO_ERR_INVALID;
  if (!op->started && audio->is_open) {
    status = panio_hal_audio_read_async(audio->slot, op->data, op->len, ctx->task_id, &op->err);
  }
  return panio_audio_finish(op, status);
}

/* @snippet panio_audio_write */
static panio_poll_t panio_audio_write(const panio_audio_t *audio, panio_audio_op_t *op,
                                      const panio_ctx_t *ctx) {
  panio_err_t status = PANIO_ERR_INVALID;
  if (!op->started && audio->is_open) {
    status = panio_hal_audio_write_async(audio->slot, op->tx, op->len, ctx->task_id, &op->err);
  }
  return panio_audio_finish(op, status);
}
