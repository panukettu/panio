/* Stand-ins for the radio on a computer, where an access point is up as soon as it is started. */
#include "panio_rt.h"

static bool is_ap_active;

static panio_err_t complete(uint8_t task_id, panio_wifi_err_t *out_err, panio_wifi_err_t result) {
  *out_err = result;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
  return PANIO_OK;
}

panio_err_t panio_hal_wifi_connect_async(const char *ssid, const char *password, uint8_t task_id,
                                         panio_wifi_err_t *out_err) {
  (void)ssid, (void)password;
  return complete(task_id, out_err, PANIO_WIFI_NOT_FOUND);
}
void panio_hal_wifi_disconnect(void) {}
bool panio_hal_wifi_is_connected(void) { return false; }
int8_t panio_hal_wifi_rssi(void) { return 0; }
const char *panio_hal_wifi_ip(void) { return "0.0.0.0"; }

panio_err_t panio_hal_wifi_start_ap_async(const char *ssid, const char *password, uint8_t channel,
                                          uint8_t task_id, panio_wifi_err_t *out_err) {
  (void)ssid, (void)password, (void)channel;
  is_ap_active = true;
  return complete(task_id, out_err, PANIO_WIFI_OK);
}
void panio_hal_wifi_stop_ap(void) { is_ap_active = false; }
bool panio_hal_wifi_is_ap_active(void) { return is_ap_active; }
const char *panio_hal_wifi_ap_ip(void) { return is_ap_active ? "192.168.4.1" : "0.0.0.0"; }
