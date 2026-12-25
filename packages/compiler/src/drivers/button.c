/* @snippet panio_button_apply */
enum { PANIO_BUTTON_IDLE = 0, PANIO_BUTTON_ARMED, PANIO_BUTTON_SETTLING, PANIO_BUTTON_HOLDING };

static bool panio_button_sample(const panio_button_t *btn) {
  return panio_hal_gpio_read(btn->pin) != btn->active_low;
}

static panio_poll_t panio_button_poll(void *raw, const panio_ctx_t *ctx);

/* Every accepted edge restarts the task, which resamples once the contact has settled. */
static void panio_button_apply(panio_button_t *btn, bool pressed) {
  btn->pressed = pressed;
  btn->has_event = true;
  btn->last_ms = panio_hal_now_ms();
  if (btn->phase == PANIO_BUTTON_IDLE) {
    btn->task = panio_rt_spawn(btn->rt, panio_button_poll, btn);
  } else {
    panio_rt_wake_task(btn->rt, btn->task);
  }
  btn->phase = PANIO_BUTTON_ARMED;
  btn->emit(pressed ? PANIO_BUTTON_PRESS : PANIO_BUTTON_RELEASE);
}

static panio_poll_t panio_button_wait(panio_button_t *btn, const panio_ctx_t *ctx, uint8_t phase,
                                      uint16_t total_ms) {
  uint32_t elapsed = panio_hal_now_ms() - btn->last_ms;
  btn->phase = phase;
  panio_rt_sleep_ms(ctx->rt, ctx->task_id, elapsed < total_ms ? total_ms - elapsed : 1);
  return PANIO_POLL_PENDING;
}

/* Settling recovers a real edge that fell inside the debounce window and was taken for a bounce. */
static panio_poll_t panio_button_poll(void *raw, const panio_ctx_t *ctx) {
  panio_button_t *btn = raw;
  if (btn->phase == PANIO_BUTTON_ARMED) {
    return panio_button_wait(btn, ctx, PANIO_BUTTON_SETTLING, btn->debounce_ms);
  }
  if (btn->phase == PANIO_BUTTON_SETTLING) {
    bool pressed = panio_button_sample(btn);
    if (pressed != btn->pressed) {
      panio_button_apply(btn, pressed);
      return PANIO_POLL_PENDING;
    }
    if (pressed && btn->long_press_ms > 0) {
      return panio_button_wait(btn, ctx, PANIO_BUTTON_HOLDING, btn->long_press_ms);
    }
  }
  bool held = btn->phase == PANIO_BUTTON_HOLDING;
  btn->phase = PANIO_BUTTON_IDLE;
  if (held) btn->emit(PANIO_BUTTON_LONG_PRESS);
  return PANIO_POLL_READY;
}

/* @snippet panio_button_init */
static void panio_button_edge(const panio_isr_event_t *event, void *user_ctx) {
  panio_button_t *btn = user_ctx;
  bool pressed = (event->arg0 != 0) != btn->active_low;
  bool settled = !btn->has_event || panio_hal_now_ms() - btn->last_ms >= btn->debounce_ms;
  if (settled && pressed != btn->pressed) panio_button_apply(btn, pressed);
}

static void panio_button_init(panio_button_t *btn, panio_gpio_pull_t pull) {
  panio_hal_gpio_configure(btn->pin, PANIO_GPIO_INPUT, pull);
  btn->pressed = panio_button_sample(btn);
  panio_rt_on_event(btn->rt, PANIO_EVENT_GPIO_EDGE, btn->pin, panio_button_edge, btn);
  panio_hal_gpio_watch_edge(btn->pin, PANIO_GPIO_EDGE_BOTH);
}

/* @snippet panio_button_is_pressed */
static bool panio_button_is_pressed(const panio_button_t *btn) { return btn->pressed; }
