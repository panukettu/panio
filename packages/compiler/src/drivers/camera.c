/* @snippet panio_camera_init */
static bool panio_camera_init(const panio_cam_cfg_t *camera, uint8_t *error) {
  panio_err_t err = panio_hal_camera_init(camera);
  *error = panio_hal_error(err);
  return err == PANIO_OK;
}

/* @snippet panio_camera_set_control */
static uint8_t panio_camera_control(uint8_t symbol) {
  switch (symbol) {
    case PANIO_SYM_hmirror:
      return 0;
    case PANIO_SYM_vflip:
      return 1;
    case PANIO_SYM_quality:
      return 2;
    case PANIO_SYM_brightness:
      return 3;
    case PANIO_SYM_contrast:
      return 4;
    default:
      return 5; /* saturation */
  }
}

static bool panio_camera_set_control(uint8_t control, int32_t value, uint8_t *error) {
  panio_err_t err = panio_hal_camera_set_control(panio_camera_control(control), value);
  *error = panio_hal_error(err);
  return err == PANIO_OK;
}

/* @snippet panio_camera_capture */
static panio_poll_t panio_camera_capture(panio_camera_op_t *op, const panio_ctx_t *ctx) {
  if (!op->started) {
    op->started = true;
    panio_err_t err =
        panio_hal_camera_capture_async(op->data, op->cap, &op->len, &op->result.value.width,
                                       &op->result.value.height, ctx->task_id, &op->err);
    if (err == PANIO_OK) return PANIO_POLL_PENDING;
    op->err = err;
  }
  op->result.ok = op->err == PANIO_OK;
  op->result.error = panio_hal_error(op->err);
  op->result.value.length = (uint32_t)op->len;
  return PANIO_POLL_READY;
}
