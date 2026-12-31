/* @snippet panio_digital_out_write */
static void panio_digital_out_write(panio_digital_out_t *dev, bool level) {
  dev->level = level;
  panio_hal_gpio_write(dev->pin, level);
}

/* @snippet panio_digital_out_init */
static void panio_digital_out_init(panio_digital_out_t *dev, bool level) {
  panio_hal_gpio_configure(dev->pin, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_digital_out_write(dev, level);
}

/* @snippet panio_digital_out_high */
static void panio_digital_out_high(panio_digital_out_t *dev) {
  panio_digital_out_write(dev, true);
}

/* @snippet panio_digital_out_low */
static void panio_digital_out_low(panio_digital_out_t *dev) {
  panio_digital_out_write(dev, false);
}

/* @snippet panio_digital_out_toggle */
static void panio_digital_out_toggle(panio_digital_out_t *dev) {
  panio_digital_out_write(dev, !dev->level);
}

/* @snippet panio_digital_out_value */
static bool panio_digital_out_value(const panio_digital_out_t *dev) { return dev->level; }

/* @snippet panio_digital_in_init */
static void panio_digital_in_edge(const panio_isr_event_t *event, void *user_ctx) {
  const panio_digital_in_t *dev = user_ctx;
  dev->emit(event->arg0 != 0);
}

static void panio_digital_in_init(panio_digital_in_t *dev, panio_gpio_pull_t pull) {
  panio_hal_gpio_configure(dev->pin, PANIO_GPIO_INPUT, pull);
  if (dev->emit == NULL) return;
  panio_rt_on_event(dev->rt, PANIO_EVENT_GPIO_EDGE, dev->pin, panio_digital_in_edge, dev);
  panio_hal_gpio_watch_edge(dev->pin, PANIO_GPIO_EDGE_BOTH);
}

/* @snippet panio_digital_in_read */
static bool panio_digital_in_read(const panio_digital_in_t *dev) {
  return panio_hal_gpio_read(dev->pin);
}

/* @snippet panio_digital_in_active */
static bool panio_digital_in_active(const panio_digital_in_t *dev) {
  return panio_hal_gpio_read(dev->pin) != dev->active_low;
}
