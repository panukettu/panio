/* @snippet panio_encoder_edge */
static void panio_encoder_edge(panio_encoder_t *dev, uint8_t pin, bool level) {
  static const int8_t transitions[] PANIO_PROGMEM = {
      0, -1, 1, 0, 1, 0, 0, -1, -1, 0, 0, 1, 0, 1, -1, 0,
  };
  uint8_t mask = pin == dev->pin_a ? 2 : 1;
  uint8_t next = level ? dev->state | mask : dev->state & ~mask;
  dev->accum += (int8_t)PANIO_READ_U8(&transitions[(dev->state << 2) | next]);
  dev->state = next;
  if (dev->accum < dev->steps_per_detent && dev->accum > -dev->steps_per_detent) return;
  int32_t delta = (dev->accum > 0) != dev->reversed ? 1 : -1;
  dev->accum = 0;
  dev->position = (int32_t)((uint32_t)dev->position + (uint32_t)delta);
  if (dev->emit != NULL) dev->emit(delta);
}

/* @snippet panio_encoder_init */
static void panio_encoder_event(const panio_isr_event_t *event, void *user_ctx) {
  panio_encoder_edge(user_ctx, event->id, event->arg0 != 0);
}

static void panio_encoder_watch(panio_encoder_t *dev, uint8_t pin) {
  panio_rt_on_event(dev->rt, PANIO_EVENT_GPIO_EDGE, pin, panio_encoder_event, dev);
  panio_hal_gpio_watch_edge(pin, PANIO_GPIO_EDGE_BOTH);
}

static void panio_encoder_init(panio_encoder_t *dev, panio_gpio_pull_t pull) {
  panio_hal_gpio_configure(dev->pin_a, PANIO_GPIO_INPUT, pull);
  panio_hal_gpio_configure(dev->pin_b, PANIO_GPIO_INPUT, pull);
  dev->state = (panio_hal_gpio_read(dev->pin_a) << 1) | panio_hal_gpio_read(dev->pin_b);
  dev->accum = 0;
  panio_encoder_watch(dev, dev->pin_a);
  panio_encoder_watch(dev, dev->pin_b);
}

/* @snippet panio_encoder_position */
static int32_t panio_encoder_position(const panio_encoder_t *dev) { return dev->position; }

/* @snippet panio_encoder_reset */
static void panio_encoder_reset(panio_encoder_t *dev) {
  dev->position = 0;
  dev->accum = 0;
}
