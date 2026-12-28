#ifndef PANIO_MOCK_HAL_H
#define PANIO_MOCK_HAL_H

#include <setjmp.h>

#include "panio_rt.h"

#define MOCK_PINS 65
#define MOCK_IRQ_QUEUE 8
#define MOCK_CAPTURE 4096

typedef struct {
  uint8_t bytes[MOCK_CAPTURE];
  uint16_t len;
} mock_capture_t;

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
#define MOCK_TEXT 256

typedef struct {
  /* Outcome of upcoming operations. mock_reset sets success, status 200, body "ok", -50 dBm. */
  panio_wifi_err_t connect_result;
  panio_wifi_err_t http_result;
  uint16_t http_status;
  const char *http_body;
  int8_t rssi;
  /* The link and the latest arguments; a NULL string is recorded as "". */
  bool connected;
  bool power_save;
  bool ap_active;
  panio_wifi_err_t ap_result;
  char ap_ssid[MOCK_TEXT];
  char ap_password[MOCK_TEXT];
  uint8_t ap_channel;
  char ssid[MOCK_TEXT];
  char password[MOCK_TEXT];
  panio_http_method_t method;
  char url[MOCK_TEXT];
  char body[MOCK_TEXT];
  char content_type[MOCK_TEXT];
} mock_wifi_t;
#endif

#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
typedef struct {
  uint16_t port;
  char tx_ip[16];
  uint16_t tx_port;
  mock_capture_t tx;
} mock_udp_t;
#endif

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
typedef struct {
  bool waiting, open;
  mock_capture_t rx, tx;
  uint8_t flags;
} mock_tcp_t;
#endif

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
#define MOCK_BLE_CHARS 16

typedef struct {
  uint8_t bytes[PANIO_BLE_MAX_LENGTH];
  uint16_t len;
  uint16_t notified; /* notifications sent while a central was connected */
} mock_ble_char_t;

typedef struct {
  panio_ble_err_t start_result; /* outcome of upcoming start_adv calls */
  const char *name;
  const panio_ble_char_def_t *defs;
  uint8_t char_count;
  bool advertising;
  bool connected;
  mock_ble_char_t chars[MOCK_BLE_CHARS];
} mock_ble_t;
#endif

#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER
typedef struct {
  /* The wiring and the latest move. A move takes its steps at max_speed, without a ramp. */
  uint8_t step, dir, enable;
  bool invert_dir, invert_enable;
  bool configured, enabled, moving;
  int32_t position;
  int32_t delta;
  uint32_t max_speed, acceleration;
} mock_stepper_t;
#endif

#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
typedef struct {
  /* Outcome of upcoming calls. mock_reset sets success. */
  panio_err_t init_result;
  panio_err_t capture_result;
  const uint8_t *frame;
  size_t frame_len;
  bool open;
  panio_cam_cfg_t cfg;
  int32_t controls[6];
} mock_camera_t;
#endif

#if defined(PANIO_USE_SD) && PANIO_USE_SD
#define MOCK_SD_FILES 8
#define MOCK_SD_PATH 249

typedef struct {
  char path[MOCK_SD_PATH]; /* "" for a free entry */
  bool is_dir;
  mock_capture_t data;
} mock_sd_file_t;

typedef struct {
  panio_sd_fs_err_t result; /* outcome of upcoming calls that reach the card */
  bool mounted;
  panio_sd_cfg_t cfg;
  uint16_t operations;
  mock_sd_file_t files[MOCK_SD_FILES];
} mock_sd_t;
#endif

#if defined(PANIO_USE_PULSE) && PANIO_USE_PULSE
#define MOCK_PULSES 128

typedef struct {
  /* The latest call. One that only sends has no timeout, and one that only listens no pulses. */
  uint8_t pin;
  uint32_t tick_hz, carrier_hz, timeout_ms;
  bool idle_level;
  uint16_t idle_ticks;
  uint16_t tx[MOCK_PULSES];
  uint16_t tx_count;
  /* Runs when a call ends. Writes what the line answers and returns the number of pulses; without
   * any, a call that listens ends with a timeout. */
  uint16_t (*answer)(uint16_t *pulses);
} mock_pulse_t;
#endif

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
#define MOCK_UUID 48

typedef struct {
  panio_ble_err_t result; /* outcome of upcoming operations of a connected peripheral */
  const panio_ble_scan_result_t *found;
  uint8_t found_count;
  const uint8_t *value; /* what is read, and what each notification has */
  uint16_t value_len;
  /* The link and the latest arguments. */
  bool connected;
  uint8_t addr[6];
  uint8_t addr_type;
  uint32_t timeout_ms;
  char service[MOCK_UUID];
  char characteristic[MOCK_UUID];
  bool with_response;
  mock_capture_t tx;
} mock_ble_central_t;
#endif

#if defined(PANIO_USE_AUDIO) && PANIO_USE_AUDIO
#define MOCK_AUDIO_SLOTS 2

typedef struct {
  bool open;
  panio_audio_cfg_t cfg;
  int16_t next; /* the next sample of a microphone, which counts up */
  mock_capture_t played;
} mock_audio_t;
#endif

typedef struct {
  uint32_t now_ms;
  bool levels[MOCK_PINS];
  uint16_t duty[MOCK_PINS];
  uint16_t adc[MOCK_PINS];
  uint8_t i2c_addr;
  panio_err_t i2c_result;
  uint8_t i2c_reply[32];
  mock_capture_t i2c_tx;
  mock_capture_t spi_tx;
  mock_capture_t uart_tx;
  mock_capture_t uart_rx;
  mock_capture_t neopixel_tx;
  mock_capture_t log;
  bool reset;
  panio_sleep_cfg_t sleep;
  panio_wake_reason_t wake_reason;
  /* Where panio_hal_reset lands on the thread that called mock_reset. With NULL or on any other
   * thread it prints the log and exits with 2. */
  jmp_buf *reset_jmp;
#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
  mock_wifi_t wifi;
#endif
#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
  mock_udp_t udp[PANIO_UDP_MAX_SLOTS];
#endif
#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
  mock_tcp_t tcp[PANIO_TCP_MAX_SLOTS];
#endif
#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
  mock_ble_t ble;
#endif
#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER
  mock_stepper_t steppers[PANIO_STEPPER_MAX_SLOTS];
#endif
#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
  mock_camera_t camera;
#endif
#if defined(PANIO_USE_SD) && PANIO_USE_SD
  mock_sd_t sd;
#endif
#if defined(PANIO_USE_PULSE) && PANIO_USE_PULSE
  mock_pulse_t pulse;
#endif
#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
  mock_ble_central_t central;
#endif
#if defined(PANIO_USE_AUDIO) && PANIO_USE_AUDIO
  mock_audio_t audio[MOCK_AUDIO_SLOTS];
#endif
} mock_hal_t;

extern mock_hal_t mock;

/* Resets the virtual board with its clock at now_ms. */
void mock_reset(uint32_t now_ms);

/* Runs the production panio_rt_run loop for ms of virtual time. Time only passes while the
 * executor sleeps or a callback calls mock_busy_ms. */
void mock_run_for(panio_rt_t *rt, uint32_t ms);
void mock_busy_ms(uint32_t ms);

void mock_gpio_edge(uint8_t pin, bool level);
void mock_gpio_edge_at(uint32_t at_ms, uint8_t pin, bool level);
/* Fires after the executor has gone idle but before it masks IRQs to sleep. */
void mock_gpio_edge_before_sleep(uint8_t pin, bool level);
/* The next alarm fires after it was armed, but before the executor sleeps, and leaves no trace. */
void mock_lose_next_alarm(void);

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
/* Gains or loses the access point. */
void mock_wifi_link(bool connected);
#endif

#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
void mock_udp_feed(uint8_t slot, const char *ip, uint16_t port, const void *bytes, uint16_t len);
#endif

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
void mock_tcp_connect(uint8_t slot);
void mock_tcp_feed(uint8_t slot, const void *bytes, uint16_t len);
#endif

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
/* A central connects or disconnects. */
void mock_ble_link(bool connected);
/* The connected central writes a characteristic; the write must be one the GATT table allows. */
void mock_ble_write(uint8_t char_id, const void *data, uint16_t len);
#endif

#if defined(PANIO_USE_SD) && PANIO_USE_SD
/* The file or folder at a path, or NULL. */
mock_sd_file_t *mock_sd_find(const char *path);
#endif

#if PANIO_CORES > 1
extern _Thread_local uint8_t mock_core;
extern _Atomic uint32_t mock_notified[PANIO_CORES];
void mock_core1_join(void);
#endif

#endif
