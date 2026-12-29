/* @snippet panio_servo_set_duty */
static void panio_servo_set_duty(panio_servo_t *dev, uint16_t duty) {
  if (!dev->attached) {
    if (panio_hal_pwm_configure(dev->pin, 50) != PANIO_OK) return;
    dev->attached = true;
  }
  panio_hal_pwm_set_duty_u16(dev->pin, duty);
}

/* @snippet panio_servo_write_us */
static void panio_servo_write_us(panio_servo_t *dev, float us) {
  if (!(us > 0.0f)) us = 0.0f;
  if (us > 20000.0f) us = 20000.0f;
  panio_servo_set_duty(dev, (uint16_t)(us / 20000.0f * 65535.0f + 0.5f));
}

/* @snippet panio_servo_write */
static void panio_servo_write(panio_servo_t *dev, float degrees) {
  float fraction = degrees / dev->range_deg;
  if (!(fraction > 0.0f)) fraction = 0.0f;
  if (fraction > 1.0f) fraction = 1.0f;
  panio_servo_write_us(dev, dev->min_us + ((float)dev->max_us - dev->min_us) * fraction);
}

/* @snippet panio_servo_detach */
static void panio_servo_detach(panio_servo_t *dev) {
  if (!dev->attached) return;
  panio_hal_pwm_stop(dev->pin);
  dev->attached = false;
}

/* @snippet panio_motor_set */
/* Without a pwm pin, in1 and in2 carry the duty themselves. */
static bool panio_motor_configure(const panio_motor_t *dev) {
  if (dev->pwm_pin == PANIO_PIN_NONE) {
    if (panio_hal_pwm_configure(dev->in1, dev->freq_hz) != PANIO_OK) return false;
    if (panio_hal_pwm_configure(dev->in2, dev->freq_hz) == PANIO_OK) return true;
    panio_hal_pwm_stop(dev->in1);
    return false;
  }
  panio_hal_gpio_configure(dev->in1, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_configure(dev->in2, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  return panio_hal_pwm_configure(dev->pwm_pin, dev->freq_hz) == PANIO_OK;
}

static void panio_motor_set(panio_motor_t *dev, bool first, bool second, uint16_t duty) {
  if (!dev->configured) dev->configured = panio_motor_configure(dev);
  if (!dev->configured) return;
  if (dev->pwm_pin == PANIO_PIN_NONE) {
    panio_hal_pwm_set_duty_u16(dev->in1, first ? duty : 0);
    panio_hal_pwm_set_duty_u16(dev->in2, second ? duty : 0);
    return;
  }
  panio_hal_gpio_write(dev->in1, first);
  panio_hal_gpio_write(dev->in2, second);
  panio_hal_pwm_set_duty_u16(dev->pwm_pin, duty);
}

/* @snippet panio_motor_coast */
static void panio_motor_coast(panio_motor_t *dev) { panio_motor_set(dev, false, false, 0); }

/* @snippet panio_motor_brake */
static void panio_motor_brake(panio_motor_t *dev) { panio_motor_set(dev, true, true, 65535); }

/* @snippet panio_motor_drive */
static void panio_motor_drive(panio_motor_t *dev, float speed) {
  if (dev->inverted) speed = -speed;
  float duty = speed < 0.0f ? -speed : speed;
  if (!(duty > 0.0f)) {
    panio_motor_coast(dev);
    return;
  }
  if (duty > 1.0f) duty = 1.0f;
  panio_motor_set(dev, speed > 0.0f, speed < 0.0f, (uint16_t)(duty * 65535.0f + 0.5f));
}
