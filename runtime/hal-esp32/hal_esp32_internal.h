#ifndef PANIO_HAL_ESP32_INTERNAL_H
#define PANIO_HAL_ESP32_INTERNAL_H

#include "panio_hal.h"

/* Hands an event to the executor of core and ends its sleep. Callable from tasks and ISRs. */
void panio_esp32_push(uint8_t core, panio_isr_event_t event);

#if (defined(PANIO_USE_WIFI) && PANIO_USE_WIFI) || (defined(PANIO_USE_BLE) && PANIO_USE_BLE)

#include "esp_err.h"

/* Wi-Fi and BLE both call these; only the first call has an effect. */
esp_err_t panio_esp32_nvs_init(void);
esp_err_t panio_esp32_event_loop_init(void);

/* Starts lwIP, with the same guarantee. Only with Wi-Fi. */
esp_err_t panio_esp32_netif_init(void);

/* Radio operations complete on core 0, so a task on core 1 could never wait for one. */
static inline bool panio_esp32_on_radio_core(void) {
#if PANIO_CORES > 1
  return panio_hal_core_id() == 0;
#else
  return true;
#endif
}

#endif

#endif
