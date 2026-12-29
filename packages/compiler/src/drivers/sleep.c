/* @snippet panio_wake_reason */
static uint8_t panio_wake_reason(void) {
  switch (panio_hal_wake_reason()) {
    case PANIO_WAKE_RESET:
      return PANIO_SYM_reset;
    case PANIO_WAKE_TIMER:
      return PANIO_SYM_timer;
    case PANIO_WAKE_PIN:
      return PANIO_SYM_pin;
    case PANIO_WAKE_WATCHDOG:
      return PANIO_SYM_watchdog;
    case PANIO_WAKE_BROWNOUT:
      return PANIO_SYM_brownout;
    default:
      return PANIO_SYM_power_on;
  }
}

/* @snippet panio_deep_sleep */
static _Noreturn void panio_deep_sleep(uint32_t timer_ms, uint8_t pin, uint8_t level) {
#if defined(PANIO_USE_PERSIST) && PANIO_USE_PERSIST
  panio_persist_flush();
#endif
  panio_hal_deep_sleep(&(panio_sleep_cfg_t){
      .timer_ms = timer_ms,
      .wake_pin = pin,
      .wake_level = level == PANIO_SYM_low ? PANIO_WAKE_LEVEL_LOW : PANIO_WAKE_LEVEL_HIGH});
}
