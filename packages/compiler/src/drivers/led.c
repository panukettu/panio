/* @snippet panio_led_set */
static void panio_led_set(panio_led_t *led, bool on) {
#ifdef PANIO_LED_PWM
  if (led->pwm_active) {
    led->pwm_active = false;
    panio_hal_pwm_stop(led->pin);
    panio_hal_gpio_configure(led->pin, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  }
#endif
  panio_hal_gpio_write(led->pin, on != led->active_low);
  led->on = on;
}

/* @snippet panio_led_init */
static void panio_led_init(panio_led_t *led) {
  panio_hal_gpio_configure(led->pin, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_led_set(led, false);
}

/* @snippet panio_led_on */
static void panio_led_on(panio_led_t *led) { panio_led_set(led, true); }

/* @snippet panio_led_off */
static void panio_led_off(panio_led_t *led) { panio_led_set(led, false); }

/* @snippet panio_led_toggle */
static void panio_led_toggle(panio_led_t *led) { panio_led_set(led, !led->on); }

/* @snippet panio_led_is_on */
static bool panio_led_is_on(const panio_led_t *led) { return led->on; }

/* @snippet panio_led_set_brightness */
static void panio_led_set_brightness(panio_led_t *led, float duty, uint32_t freq_hz) {
  float level = duty < 0.0f ? 0.0f : duty > 1.0f ? 1.0f : duty;
  if (!led->pwm_active) {
    led->pwm_active = true;
    panio_hal_pwm_configure(led->pin, freq_hz);
  }
  float driven = led->active_low ? 1.0f - level : level;
  panio_hal_pwm_set_duty_u16(led->pin, (uint16_t)(driven * 65535.0f + 0.5f));
  led->on = level > 0.0f;
}

/* @snippet panio_led_set_duty */
/* A brightness that the compiler knows. The duty is for the pin, so for an LED that is active low it
 * is the time that it is off. */
static void panio_led_set_duty(panio_led_t *led, uint16_t duty, bool on, uint32_t freq_hz) {
  if (!led->pwm_active) {
    led->pwm_active = true;
    panio_hal_pwm_configure(led->pin, freq_hz);
  }
  panio_hal_pwm_set_duty_u16(led->pin, duty);
  led->on = on;
}
