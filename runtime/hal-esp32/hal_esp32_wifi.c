/* Wi-Fi station, access point and HTTP client over esp_wifi and esp_http_client.
 *
 * Driver events arrive in the system event task, requests run in a worker task. A lost link stays
 * lost until the next connect. */

#include "hal_esp32_internal.h"

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI

#include <string.h>

#include "esp_crt_bundle.h"
#include "esp_event.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_tls_errors.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#define CONNECT_TIMEOUT_US 30000000
#define AP_STATIONS 4
#define MAX_CHANNEL 13
#define MIN_WPA_PASSWORD 8
#define MAX_WPA_PASSWORD 63
#define HTTP_TIMEOUT_MS 10000
#define HTTP_STACK 8192
#define HTTP_PRIORITY 1 /* the executors' own: a TLS handshake computes for up to seconds */

/* ---- The operation in flight ---- */

enum {
  IDLE = 0,
  STARTING = 1, /* connect: the station is about to start */
  JOINING = 2,  /* connect: waiting for the access point, then for an address */
  REQUESTING = 4,
  STOPPING = 8 /* connect: given up, but the station is still going down */
};

enum { UNTRIED = 0, READY, FAILED };

static struct {
  volatile uint8_t phase;
  uint8_t task_id;
  uint8_t driver;     /* UNTRIED, READY or FAILED */
  uint8_t wanted : 2; /* WIFI_MODE_STA and WIFI_MODE_AP are independent bits */
  uint8_t locked : 1; /* without a mutex */
  uint8_t power_save_disabled : 1;
  panio_wifi_err_t *out_err;
} radio;

/* The driver defaults to MIN_MODEM. Only a program that overrides it needs the setter. */
static esp_err_t (*set_ps)(wifi_ps_type_t);

static void begin(uint8_t phase, uint8_t task_id, panio_wifi_err_t *out_err) {
  radio.task_id = task_id;
  radio.out_err = out_err;
  radio.phase = phase;
}

static esp_timer_handle_t deadline; /* of a connect */

/* Does nothing and returns false unless the operation is in one of phases. The deadline stops before
 * the executor can start another connect, which sets its own. */
static bool finish(uint8_t phases, panio_wifi_err_t err) {
  uint32_t irq = panio_hal_irq_save();
  uint8_t task_id = radio.task_id;
  bool pending = (radio.phase & phases) != 0;
  if (pending) {
    esp_timer_stop(deadline);
    *radio.out_err = err;
    radio.phase = IDLE;
  }
  panio_hal_irq_restore(irq);
  if (pending)
    panio_esp32_push(0, (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
  return pending;
}

/* Takes a connect away from the events and the deadline. The next operation can start only once the
 * caller has turned the station off and called finish. */
static bool give_up_connect(void) {
  uint32_t irq = panio_hal_irq_save();
  bool connecting = (radio.phase & (STARTING | JOINING)) != 0;
  if (connecting) radio.phase = STOPPING;
  panio_hal_irq_restore(irq);
  return connecting;
}

/* ---- Radio ---- */

/* Both executors and the timer task switch interfaces. The lock is never taken in a critical
 * section or an event callback. */

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP

static SemaphoreHandle_t radio_mutex;

static void create_radio_lock(void) {
  static StaticSemaphore_t storage;
  radio_mutex = xSemaphoreCreateMutexStatic(&storage);
}

static void lock_radio(void) { xSemaphoreTake(radio_mutex, portMAX_DELAY); }
static void unlock_radio(void) { xSemaphoreGive(radio_mutex); }

#else

/* Firmware without a server is spared the 92 bytes of SRAM that the mutex takes. */
static void create_radio_lock(void) {}

/* Writes only to a free lock, since the holder may be changing wanted in the same byte. */
static bool try_lock_radio(void) {
  uint32_t irq = panio_hal_irq_save();
  bool is_free = !radio.locked;
  if (is_free) radio.locked = 1;
  panio_hal_irq_restore(irq);
  return is_free;
}

static void lock_radio(void) {
  while (!try_lock_radio()) vTaskDelay(1);
}

static void unlock_radio(void) { radio.locked = 0; }

#endif

void panio_hal_wifi_set_power_save(bool enabled) {
  if (!panio_esp32_on_radio_core()) return;
  bool ready = radio.driver == READY;
  if (ready) lock_radio();
  set_ps = esp_wifi_set_ps;
  radio.power_save_disabled = !enabled;
  if (ready) {
    (void)esp_wifi_set_ps(enabled ? WIFI_PS_MIN_MODEM : WIFI_PS_NONE);
    unlock_radio();
  }
}

static esp_err_t start_radio(void) {
  esp_err_t err = esp_wifi_start();
  if (err == ESP_OK && set_ps != NULL)
    (void)set_ps(radio.power_save_disabled ? WIFI_PS_NONE : WIFI_PS_MIN_MODEM);
  return err;
}

/* Needs the lock, like switch_on. The radio stops with the last interface; until then the other one
 * keeps its links. */
static void switch_off(wifi_mode_t interface) {
  if ((radio.wanted & interface) == 0) return;
  radio.wanted &= (uint8_t)~interface;
  if (radio.wanted == WIFI_MODE_NULL) esp_wifi_stop();
  else esp_wifi_set_mode((wifi_mode_t)radio.wanted);
}

/* Configuring an interface that did not come on fails. */
static void switch_on(wifi_mode_t interface) {
  radio.wanted |= (uint8_t)interface;
  esp_wifi_set_mode((wifi_mode_t)radio.wanted);
}

/* The lock exists once the driver is ready. Before that, every interface is off. */
static void turn_off(wifi_mode_t interface) {
  if (radio.driver != READY) return;
  lock_radio();
  switch_off(interface);
  unlock_radio();
}

/* ---- Station ---- */

static volatile uint32_t address; /* 0 while disconnected */

static void set_address(uint32_t value) {
  bool changed = (address != 0) != (value != 0);
  address = value;
  if (changed)
    panio_esp32_push(0, (panio_isr_event_t){.type = PANIO_EVENT_WIFI, .arg0 = value != 0});
}

static panio_wifi_err_t join_error(uint8_t reason) {
  switch (reason) {
    case WIFI_REASON_NO_AP_FOUND:
    case WIFI_REASON_NO_AP_FOUND_IN_RSSI_THRESHOLD:
      return PANIO_WIFI_NOT_FOUND;
    case WIFI_REASON_MIC_FAILURE:
    case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT:
    case WIFI_REASON_802_1X_AUTH_FAILED:
    case WIFI_REASON_AUTH_FAIL:
    case WIFI_REASON_HANDSHAKE_TIMEOUT:
    case WIFI_REASON_NO_AP_FOUND_W_COMPATIBLE_SECURITY:
    case WIFI_REASON_NO_AP_FOUND_IN_AUTHMODE_THRESHOLD:
      return PANIO_WIFI_AUTH_FAILED;
    default:
      return PANIO_WIFI_CONNECT_FAILED;
  }
}

static void start_joining(void) {
  uint32_t irq = panio_hal_irq_save();
  if (radio.phase == STARTING) radio.phase = JOINING;
  panio_hal_irq_restore(irq);
}

/* A connect restarts the station, so whatever is still queued from the previous link precedes
 * WIFI_EVENT_STA_START and cannot be mistaken for the outcome of the new attempt. */
static void on_wifi_event(void *context, esp_event_base_t base, int32_t id, void *data) {
  (void)context, (void)base;
  if (id == WIFI_EVENT_STA_START) {
    start_joining();
  } else if (id == WIFI_EVENT_STA_STOP) {
    set_address(0);
  } else if (id == WIFI_EVENT_STA_DISCONNECTED) {
    set_address(0);
    finish(JOINING, join_error(((const wifi_event_sta_disconnected_t *)data)->reason));
  }
}

static void on_got_ip(void *context, esp_event_base_t base, int32_t id, void *data) {
  (void)context, (void)base, (void)id;
  set_address(((const ip_event_got_ip_t *)data)->ip_info.ip.addr);
  finish(JOINING, PANIO_WIFI_OK);
}

static void on_deadline(void *context) {
  (void)context;
  if (!give_up_connect()) return;
  turn_off(WIFI_MODE_STA);
  finish(STOPPING, PANIO_WIFI_TIMEOUT);
}

/* An access point that joins a running station is on air before it takes its configuration. Without
 * this one it would be visible and open to everybody for that moment. */
static bool hide_unconfigured_ap(void) {
  wifi_config_t config = {.ap = {
                              .ssid = "panio",
                              .password = "unconfigured",
                              .channel = 1,
                              .authmode = WIFI_AUTH_WPA2_PSK,
                              .ssid_hidden = 1,
                              .max_connection = 1,
                          }};
  return esp_wifi_set_mode(WIFI_MODE_AP) == ESP_OK &&
         esp_wifi_set_config(WIFI_IF_AP, &config) == ESP_OK &&
         esp_wifi_set_mode(WIFI_MODE_NULL) == ESP_OK;
}

static bool init_driver(void) {
  if (panio_esp32_nvs_init() != ESP_OK || esp_netif_init() != ESP_OK) return false;
  if (panio_esp32_event_loop_init() != ESP_OK) return false;
  esp_netif_create_default_wifi_sta(); /* aborts when it fails */
  wifi_init_config_t config = WIFI_INIT_CONFIG_DEFAULT();
  return esp_wifi_init(&config) == ESP_OK && esp_wifi_set_storage(WIFI_STORAGE_RAM) == ESP_OK &&
         hide_unconfigured_ap();
}

static bool init_events(void) {
  esp_timer_create_args_t timer = {.callback = on_deadline, .name = "panio_wifi"};
  return esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_wifi_event, NULL) == ESP_OK &&
         esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_got_ip, NULL) == ESP_OK &&
         esp_timer_create(&timer, &deadline) == ESP_OK;
}

static bool radio_ready(void) {
  if (radio.driver == UNTRIED) {
    create_radio_lock();
    radio.driver = init_driver() && init_events() ? READY : FAILED;
  }
  return radio.driver == READY;
}

/* Next to a running access point the station starts at once, but takes no configuration before. */
static esp_err_t restart_station(const char *ssid, size_t ssid_len, const char *password,
                                 size_t password_len) {
  wifi_config_t config = {.sta = {
                              .threshold.authmode =
                                  password_len > 0 ? WIFI_AUTH_WPA_PSK : WIFI_AUTH_OPEN,
                              .sae_pwe_h2e = WPA3_SAE_PWE_BOTH,
                          }};
  memcpy(config.sta.ssid, ssid, ssid_len);
  memcpy(config.sta.password, password, password_len);
  lock_radio();
  switch_off(WIFI_MODE_STA);
  switch_on(WIFI_MODE_STA);
  esp_err_t err = esp_wifi_set_config(WIFI_IF_STA, &config);
  if (err == ESP_OK) err = start_radio();
  if (err == ESP_OK) err = esp_wifi_connect();
  if (err != ESP_OK) switch_off(WIFI_MODE_STA);
  unlock_radio();
  return err;
}

panio_err_t panio_hal_wifi_connect_async(const char *ssid, const char *password, uint8_t task_id,
                                         panio_wifi_err_t *out_err) {
  size_t ssid_len = strlen(ssid);
  size_t password_len = strlen(password);
  if (!panio_esp32_on_radio_core() || ssid_len == 0) return PANIO_ERR_INVALID;
  if (ssid_len > sizeof((wifi_sta_config_t *)0)->ssid) return PANIO_ERR_INVALID;
  if (password_len > sizeof((wifi_sta_config_t *)0)->password) return PANIO_ERR_INVALID;
  if (radio.phase != IDLE) return PANIO_ERR_BUSY;
  if (!radio_ready()) return PANIO_ERR_BUS;
  begin(STARTING, task_id, out_err);
  esp_timer_start_once(deadline, CONNECT_TIMEOUT_US);
  if (restart_station(ssid, ssid_len, password, password_len) != ESP_OK)
    finish(STARTING | JOINING, PANIO_WIFI_IO_ERROR);
  return PANIO_OK;
}

void panio_hal_wifi_disconnect(void) {
  bool connecting = give_up_connect();
  turn_off(WIFI_MODE_STA);
  if (connecting) finish(STOPPING, PANIO_WIFI_DISCONNECTED);
}

bool panio_hal_wifi_is_connected(void) { return address != 0; }

int8_t panio_hal_wifi_rssi(void) {
  int rssi;
  return address != 0 && esp_wifi_sta_get_rssi(&rssi) == ESP_OK ? (int8_t)rssi : 0;
}

const char *panio_hal_wifi_ip(void) {
  static char text[16];
  esp_ip4_addr_t ip = {.addr = address};
  return esp_ip4addr_ntoa(&ip, text, sizeof text);
}

/* ---- Access point ---- */

static esp_netif_t *ap_netif; /* also runs the DHCP server */

static bool access_point_ready(void) {
  if (ap_netif == NULL && radio_ready()) ap_netif = esp_netif_create_default_wifi_ap();
  return ap_netif != NULL;
}

static esp_err_t start_access_point(const char *ssid, const char *password, uint8_t channel) {
  size_t password_len = strlen(password);
  wifi_config_t config = {.ap = {
                              .ssid_len = (uint8_t)strlen(ssid),
                              .channel = channel != 0 ? channel : 1,
                              .authmode = password_len > 0 ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN,
                              .max_connection = AP_STATIONS,
                          }};
  memcpy(config.ap.ssid, ssid, config.ap.ssid_len);
  memcpy(config.ap.password, password, password_len);
  lock_radio();
  switch_on(WIFI_MODE_AP);
  esp_err_t err = esp_wifi_set_config(WIFI_IF_AP, &config);
  if (err == ESP_OK) err = start_radio();
  if (err != ESP_OK) switch_off(WIFI_MODE_AP);
  unlock_radio();
  return err;
}

/* The driver starts an access point before it returns, so the operation never stays in flight. */
panio_err_t panio_hal_wifi_start_ap_async(const char *ssid, const char *password, uint8_t channel,
                                          uint8_t task_id, panio_wifi_err_t *out_err) {
  size_t ssid_len = strlen(ssid);
  size_t password_len = strlen(password);
  if (!panio_esp32_on_radio_core() || channel > MAX_CHANNEL) return PANIO_ERR_INVALID;
  if (ssid_len == 0 || ssid_len > sizeof((wifi_ap_config_t *)0)->ssid) return PANIO_ERR_INVALID;
  if (password_len > 0 && password_len < MIN_WPA_PASSWORD) return PANIO_ERR_INVALID;
  if (password_len > MAX_WPA_PASSWORD) return PANIO_ERR_INVALID;
  if (radio.phase != IDLE) return PANIO_ERR_BUSY;
  if (!access_point_ready()) return PANIO_ERR_BUS;
  bool started = start_access_point(ssid, password, channel) == ESP_OK;
  *out_err = started ? PANIO_WIFI_OK : PANIO_WIFI_IO_ERROR;
  panio_esp32_push(0, (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
  return PANIO_OK;
}

void panio_hal_wifi_stop_ap(void) { turn_off(WIFI_MODE_AP); }

bool panio_hal_wifi_is_ap_active(void) { return (radio.wanted & WIFI_MODE_AP) != 0; }

const char *panio_hal_wifi_ap_ip(void) {
  static char text[16];
  esp_netif_ip_info_t info = {0};
  if (panio_hal_wifi_is_ap_active()) esp_netif_get_ip_info(ap_netif, &info);
  return esp_ip4addr_ntoa(&info.ip, text, sizeof text);
}

/* ---- Raw lwIP ---- */

/* May precede every other use of the radio. Creates lwIP's lock. */
esp_err_t panio_esp32_netif_init(void) { return esp_netif_init(); }

/* ---- HTTP client ---- */

static struct {
  esp_http_client_method_t method;
  const char *url;
  const char *body;
  const char *content_type;
  char *rx_buf;
  uint16_t rx_cap;
  uint16_t rx_len;
  bool overflow;
  uint16_t *out_status;
  uint16_t *out_len;
} request;

static esp_err_t on_http_event(esp_http_client_event_t *event) {
  if (event->event_id != HTTP_EVENT_ON_DATA) return ESP_OK;
  size_t room = request.rx_cap - 1u - request.rx_len;
  size_t len = (size_t)event->data_len;
  if (len > room) {
    request.overflow = true;
    len = room;
  }
  memcpy(request.rx_buf + request.rx_len, event->data, len);
  request.rx_len = (uint16_t)(request.rx_len + len);
  return ESP_OK;
}

static panio_wifi_err_t http_error(esp_http_client_handle_t client, esp_err_t err) {
  esp_err_t cause = esp_http_client_get_and_clear_last_tls_error(client, NULL, NULL);
  if (address == 0) return PANIO_WIFI_DISCONNECTED;
  if (cause == ESP_ERR_ESP_TLS_CANNOT_RESOLVE_HOSTNAME) return PANIO_WIFI_DNS_FAILED;
  if (cause == ESP_ERR_ESP_TLS_CONNECTION_TIMEOUT || err == ESP_ERR_HTTP_EAGAIN ||
      err == ESP_ERR_HTTP_READ_TIMEOUT)
    return PANIO_WIFI_TIMEOUT;
  return err == ESP_ERR_HTTP_CONNECT ? PANIO_WIFI_CONNECT_FAILED : PANIO_WIFI_IO_ERROR;
}

static esp_err_t send_request(esp_http_client_handle_t client) {
  if (request.body != NULL) {
    const char *type = request.content_type != NULL ? request.content_type : "text/plain";
    esp_err_t err = esp_http_client_set_header(client, "Content-Type", type);
    if (err != ESP_OK) return err;
    err = esp_http_client_set_post_field(client, request.body, (int)strlen(request.body));
    if (err != ESP_OK) return err;
  }
  return esp_http_client_perform(client);
}

static panio_wifi_err_t perform(uint16_t *status) {
  esp_http_client_config_t config = {
      .url = request.url,
      .method = request.method,
      .timeout_ms = HTTP_TIMEOUT_MS,
      .disable_auto_redirect = true,
      .event_handler = on_http_event,
      .crt_bundle_attach = esp_crt_bundle_attach,
  };
  esp_http_client_handle_t client = esp_http_client_init(&config);
  if (client == NULL) return PANIO_WIFI_IO_ERROR;
  esp_err_t err = send_request(client);
  panio_wifi_err_t result = err == ESP_OK ? PANIO_WIFI_OK : http_error(client, err);
  if (err == ESP_OK) *status = (uint16_t)esp_http_client_get_status_code(client);
  esp_http_client_cleanup(client);
  return result == PANIO_WIFI_OK && request.overflow ? PANIO_WIFI_BUFFER_OVERFLOW : result;
}

static void finish_request(uint16_t status, panio_wifi_err_t err) {
  uint16_t len = status != 0 ? request.rx_len : 0;
  request.rx_buf[len] = '\0';
  *request.out_len = len;
  *request.out_status = status;
  finish(REQUESTING, err);
}

static void http_worker(void *context) {
  (void)context;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    uint16_t status = 0;
    panio_wifi_err_t err = perform(&status);
    finish_request(status, err);
  }
}

/* A failed request is a result here, not something to print. */
static TaskHandle_t http_task(void) {
  static TaskHandle_t task;
  if (task == NULL) {
    esp_log_level_set("esp-tls", ESP_LOG_NONE);
    esp_log_level_set("transport_base", ESP_LOG_NONE);
    esp_log_level_set("HTTP_CLIENT", ESP_LOG_NONE);
    xTaskCreate(http_worker, "panio_http", HTTP_STACK, NULL, HTTP_PRIORITY, &task);
  }
  return task;
}

panio_err_t panio_hal_wifi_http_async(panio_http_method_t method, const char *url, const char *body,
                                      const char *content_type, char *rx_buf, uint16_t rx_cap,
                                      uint16_t *out_status, uint16_t *out_len, uint8_t task_id,
                                      panio_wifi_err_t *out_err) {
  if (!panio_esp32_on_radio_core()) return PANIO_ERR_INVALID;
  if (radio.phase != IDLE) return PANIO_ERR_BUSY;
  TaskHandle_t worker = http_task();
  if (worker == NULL) return PANIO_ERR_BUS;
  request.method = method == PANIO_HTTP_POST ? HTTP_METHOD_POST : HTTP_METHOD_GET;
  request.url = url;
  request.body = body;
  request.content_type = content_type;
  request.rx_buf = rx_buf;
  request.rx_cap = rx_cap;
  request.rx_len = 0;
  request.overflow = false;
  request.out_status = out_status;
  request.out_len = out_len;
  begin(REQUESTING, task_id, out_err);
  if (address == 0) finish_request(0, PANIO_WIFI_DISCONNECTED);
  else xTaskNotifyGive(worker);
  return PANIO_OK;
}

#else

typedef int panio_esp32_wifi_unused_t;

#endif
