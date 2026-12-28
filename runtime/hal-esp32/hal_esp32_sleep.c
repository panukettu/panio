/* Wake reasons and deep sleep. They are apart from hal_esp32.c because esp_reset_reason links a
 * start-up function, which costs flash and SRAM even if nothing calls it. */

#include "hal_esp32_internal.h"

#include "driver/gpio.h"
#include "esp_sleep.h"
#include "esp_system.h"
#include "soc/soc_caps.h"

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
#include "esp_wifi.h"
#endif

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
#include "esp_bt.h"
#include "nimble/nimble_port.h"
#endif

panio_wake_reason_t panio_hal_wake_reason(void) {
  switch (esp_sleep_get_wakeup_cause()) {
    case ESP_SLEEP_WAKEUP_TIMER:
      return PANIO_WAKE_TIMER;
    case ESP_SLEEP_WAKEUP_EXT0:
    case ESP_SLEEP_WAKEUP_EXT1:
    case ESP_SLEEP_WAKEUP_GPIO:
      return PANIO_WAKE_PIN;
    default:
      break;
  }
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON:
      return PANIO_WAKE_POWER_ON;
    case ESP_RST_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_INT_WDT:
      return PANIO_WAKE_WATCHDOG;
    case ESP_RST_BROWNOUT:
      return PANIO_WAKE_BROWNOUT;
    default:
      return PANIO_WAKE_RESET;
  }
}

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
static void stop_ble(void) {
  if (esp_bt_controller_get_status() != ESP_BT_CONTROLLER_STATUS_ENABLED) return;
  panio_hal_ble_stop_adv();
  if (nimble_port_stop() == 0) nimble_port_deinit();
}
#endif

static esp_err_t arm_wake_pin(uint8_t pin, panio_wake_level_t level) {
  gpio_num_t gpio = (gpio_num_t)pin;
  if (!panio_esp32_is_gpio(pin) || !esp_sleep_is_valid_wakeup_gpio(gpio)) return ESP_ERR_INVALID_ARG;
  bool high = level == PANIO_WAKE_LEVEL_HIGH;
#if SOC_PM_SUPPORT_EXT0_WAKEUP
  return esp_sleep_enable_ext0_wakeup(gpio, high);
#elif SOC_PM_SUPPORT_EXT1_WAKEUP
  return esp_sleep_enable_ext1_wakeup_io(UINT64_C(1) << pin,
                                          high ? ESP_EXT1_WAKEUP_ANY_HIGH : ESP_EXT1_WAKEUP_ANY_LOW);
#else
  return esp_deep_sleep_enable_gpio_wakeup(UINT64_C(1) << pin,
                                            high ? ESP_GPIO_WAKEUP_GPIO_HIGH : ESP_GPIO_WAKEUP_GPIO_LOW);
#endif
}

#ifdef PANIO_ESP32_POWER_HOLD_PIN
/* Deep sleep turns the output driver off, so the pad itself keeps the level until the next boot. */
static void latch_power(void) { gpio_hold_en(PANIO_ESP32_POWER_HOLD_PIN); }
#else
static void latch_power(void) {}
#endif

_Noreturn void panio_hal_deep_sleep(const panio_sleep_cfg_t *cfg) {
  panio_esp32_uart_drain();
#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
  stop_ble();
#endif
#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
  esp_wifi_stop();
#endif
  panio_esp32_flush_console();
  if (cfg->timer_ms)
    ESP_ERROR_CHECK(esp_sleep_enable_timer_wakeup((uint64_t)cfg->timer_ms * 1000ULL));
  if (cfg->wake_pin != PANIO_PIN_NONE)
    ESP_ERROR_CHECK(arm_wake_pin(cfg->wake_pin, cfg->wake_level));
  latch_power();
  esp_deep_sleep_start();
}
