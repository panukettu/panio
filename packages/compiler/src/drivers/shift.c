/* @snippet panio_shift_out_init */
static void panio_shift_out_init(const panio_shift_out_t *dev) {
  const uint8_t pins[] = {dev->data, dev->clock, dev->latch};
  for (uint8_t i = 0; i < sizeof pins; i++) {
    if (pins[i] == PANIO_PIN_NONE) continue;
    panio_hal_gpio_configure(pins[i], PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
    panio_hal_gpio_write(pins[i], false);
  }
}

/* @snippet panio_shift_out_write */
/* The registers take a bit on each rising edge of the clock. */
static void panio_shift_out_byte(const panio_shift_out_t *dev, uint8_t value) {
  for (uint8_t i = 0; i < 8; i++) {
    uint8_t bit = dev->lsb_first ? i : 7 - i;
    panio_hal_gpio_write(dev->data, (value >> bit) & 1);
    panio_hal_gpio_write(dev->clock, true);
    panio_hal_gpio_write(dev->clock, false);
  }
}

/* One latch pulse at the end changes the outputs of the whole chain at once. */
static void panio_shift_out_write(const panio_shift_out_t *dev, const uint8_t *data, uint16_t len,
                                  bool in_flash) {
  for (uint16_t i = 0; i < len; i++) {
    uint8_t value;
    panio_dev_load(&value, &data[i], 1, in_flash);
    panio_shift_out_byte(dev, value);
  }
  if (dev->latch == PANIO_PIN_NONE) return;
  panio_hal_gpio_write(dev->latch, true);
  panio_hal_gpio_write(dev->latch, false);
}

/* @snippet panio_shift_out_write_byte */
static void panio_shift_out_write_byte(const panio_shift_out_t *dev, uint8_t value) {
  panio_shift_out_write(dev, &value, 1, false);
}

/* @snippet panio_shift_in_init */
static void panio_shift_in_init(const panio_shift_in_t *dev) {
  panio_hal_gpio_configure(dev->data, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_configure(dev->clock, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_write(dev->clock, false);
  panio_hal_gpio_configure(dev->load, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_write(dev->load, true);
}

/* @snippet panio_shift_in_read */
/* Loading puts the first bit on the data pin. Each rising edge of the clock brings the next one. */
static void panio_shift_in_read(const panio_shift_in_t *dev, uint8_t *into, uint16_t len) {
  panio_hal_gpio_write(dev->load, false);
  panio_hal_gpio_write(dev->load, true);
  for (uint16_t i = 0; i < len; i++) {
    uint8_t value = 0;
    for (uint8_t bit = 0; bit < 8; bit++) {
      uint8_t mask = dev->lsb_first ? (uint8_t)(1u << bit) : (uint8_t)(0x80u >> bit);
      if (panio_hal_gpio_read(dev->data)) value |= mask;
      panio_hal_gpio_write(dev->clock, true);
      panio_hal_gpio_write(dev->clock, false);
    }
    into[i] = value;
  }
}

/* @snippet panio_shift_in_read_byte */
static uint8_t panio_shift_in_read_byte(const panio_shift_in_t *dev) {
  uint8_t value;
  panio_shift_in_read(dev, &value, 1);
  return value;
}
