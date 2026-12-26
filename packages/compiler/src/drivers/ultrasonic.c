/* @snippet PANIO_SONAR_WAIT */
enum {
  PANIO_SONAR_IDLE, PANIO_SONAR_TRIGGER, PANIO_SONAR_WAIT, PANIO_SONAR_HIGH, PANIO_SONAR_DONE
};

/* @snippet panio_ultrasonic_edge */
static void panio_ultrasonic_edge(const panio_isr_event_t *event, void *user_ctx) {
  panio_ultrasonic_t *dev = user_ctx;
  if (dev->phase == PANIO_SONAR_WAIT && event->arg0) {
    dev->rise_us = event->arg1;
    dev->phase = PANIO_SONAR_HIGH;
  } else if (dev->phase == PANIO_SONAR_HIGH && !event->arg0) {
    dev->fall_us = event->arg1;
    dev->phase = PANIO_SONAR_DONE;
    panio_rt_wake_task(dev->rt, dev->active_task);
  }
}

/* @snippet panio_ultrasonic_init */
static void panio_ultrasonic_init(panio_ultrasonic_t *dev) {
  panio_hal_gpio_configure(dev->trigger, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_configure(dev->echo, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_write(dev->trigger, false);
  dev->active_task = PANIO_TASK_NONE;
  panio_rt_on_event(dev->rt, PANIO_EVENT_GPIO_EDGE, dev->echo, panio_ultrasonic_edge, dev);
  panio_hal_gpio_watch_edge(dev->echo, PANIO_GPIO_EDGE_BOTH);
}

/* @snippet panio_ultrasonic_read */
static panio_poll_t panio_ultrasonic_read(panio_ultrasonic_t *dev, panio_ultrasonic_op_t *op,
                                          const panio_ctx_t *ctx) {
  if (dev->phase == PANIO_SONAR_IDLE) {
    dev->active_task = ctx->task_id;
    dev->phase = PANIO_SONAR_TRIGGER;
    panio_hal_gpio_write(dev->trigger, true);
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, 2);
    return PANIO_POLL_PENDING;
  }
  if (dev->active_task != ctx->task_id) {
    op->result.error = PANIO_SYM_timeout;
    return PANIO_POLL_READY;
  }
  if (dev->phase == PANIO_SONAR_TRIGGER) {
    dev->phase = PANIO_SONAR_WAIT;
    panio_hal_gpio_write(dev->trigger, false);
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, (dev->max_us + 3999UL) / 1000);
    return PANIO_POLL_PENDING;
  }
  uint16_t echo_us = (uint16_t)(dev->fall_us - dev->rise_us);
  op->result.ok = dev->phase == PANIO_SONAR_DONE && echo_us <= dev->max_us;
  if (op->result.ok) {
    op->result.value = echo_us / 58.0f;
  } else {
    op->result.error = PANIO_SYM_timeout;
  }
  dev->phase = PANIO_SONAR_IDLE;
  dev->active_task = PANIO_TASK_NONE;
  return PANIO_POLL_READY;
}
