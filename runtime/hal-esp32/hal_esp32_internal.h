#ifndef PANIO_HAL_ESP32_INTERNAL_H
#define PANIO_HAL_ESP32_INTERNAL_H

#include "panio_hal.h"
#include "driver/ledc.h"
#include "driver/rmt_tx.h"
#include "driver/spi_master.h"

/* False for the pin that holds the power on. */
bool panio_esp32_is_gpio(uint8_t pin);

/* Both block until the bytes have left the chip. */
void panio_esp32_flush_console(void);
void panio_esp32_uart_drain(void);

bool panio_esp32_ledc_reserve(ledc_mode_t mode, ledc_timer_t timer, ledc_channel_t ch);
void panio_esp32_ledc_release(ledc_mode_t mode, ledc_timer_t timer, ledc_channel_t ch);

/* The caller enables the TX channel after configuring its encoder and callbacks. */
esp_err_t panio_esp32_rmt_tx_acquire(const rmt_tx_channel_config_t *config,
                                      rmt_channel_handle_t *out);
void panio_esp32_rmt_tx_release(rmt_channel_handle_t channel);

spi_host_device_t panio_esp32_spi_host_of(uint8_t bus);
esp_err_t panio_esp32_spi_host_acquire(spi_host_device_t host, uint8_t mosi, uint8_t miso,
                                       uint8_t sck);
void panio_esp32_spi_host_release(spi_host_device_t host);

#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
bool panio_esp32_sccb_claim(void);
void panio_esp32_sccb_release(void);
#endif

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
bool panio_esp32_ble_start_host(void);
#endif

#if defined(PANIO_USE_PSRAM) && PANIO_USE_PSRAM
/* Does nothing. Its caller makes the linker keep the start-up functions of the PSRAM. */
void panio_esp32_psram_link(void);
#endif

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
