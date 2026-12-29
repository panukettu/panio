#ifndef PANIO_HAL_H
#define PANIO_HAL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifndef PANIO_CORES
#define PANIO_CORES 1
#endif

#define PANIO_PIN_NONE 0xFF

typedef enum {
  PANIO_OK = 0,
  PANIO_ERR_NACK,
  PANIO_ERR_BUS,
  PANIO_ERR_TIMEOUT,
  PANIO_ERR_ARB,
  PANIO_ERR_FRAMING,
  PANIO_ERR_OVERRUN,
  PANIO_ERR_INVALID,
  PANIO_ERR_BUSY
} panio_err_t;

typedef enum { PANIO_GPIO_INPUT = 0, PANIO_GPIO_OUTPUT, PANIO_GPIO_OPEN_DRAIN } panio_gpio_mode_t;

typedef enum { PANIO_GPIO_PULL_NONE = 0, PANIO_GPIO_PULL_UP, PANIO_GPIO_PULL_DOWN } panio_gpio_pull_t;

typedef enum {
  PANIO_GPIO_EDGE_NONE = 0,
  PANIO_GPIO_EDGE_RISE,
  PANIO_GPIO_EDGE_FALL,
  PANIO_GPIO_EDGE_BOTH
} panio_gpio_edge_t;

typedef enum {
  PANIO_NEOPIXEL_GRB = 0,
  PANIO_NEOPIXEL_RGB,
  PANIO_NEOPIXEL_GRBW,
  PANIO_NEOPIXEL_RGBW
} panio_neopixel_order_t;

/* ---- ISR events (HAL -> executor) ---- */

typedef enum {
  PANIO_EVENT_TASK_WAKE = 0, /* id = task_id of the async operation that completed */
  PANIO_EVENT_GPIO_EDGE,     /* id = pin, arg0 = level, arg1 = low 16 bits of now_us at the edge */
  PANIO_EVENT_WIFI,          /* id = 0, arg0 = 1 connected, 0 disconnected */
  PANIO_EVENT_BLE,           /* id = 0, arg0 = 1 connected, 0 disconnected */
  PANIO_EVENT_BLE_WRITE      /* id = characteristic index, arg0 = byte length of the new value */
} panio_event_type_t;

typedef struct {
  uint8_t type;
  uint8_t id;
  uint16_t arg0;
  uint16_t arg1;
} panio_isr_event_t;

/* Implemented by runtime/rt, called by HAL ISRs. Routes to the executor of the calling core.
 * Returns false if the event was dropped; PANIO_EVENT_TASK_WAKE is never dropped. */
bool panio_rt_isr_push(panio_isr_event_t event);

/* ---- Lifecycle & timing ---- */

void panio_hal_init(void);
/* Sends any buffered log output, then resets the MCU. */
_Noreturn void panio_hal_reset(void);

typedef enum {
  PANIO_WAKE_POWER_ON = 0,
  PANIO_WAKE_RESET,
  PANIO_WAKE_TIMER,
  PANIO_WAKE_PIN,
  PANIO_WAKE_WATCHDOG,
  PANIO_WAKE_BROWNOUT
} panio_wake_reason_t;

typedef enum { PANIO_WAKE_LEVEL_LOW = 0, PANIO_WAKE_LEVEL_HIGH = 1 } panio_wake_level_t;

typedef struct {
  uint32_t timer_ms; /* 0 disables the timer */
  uint8_t wake_pin;  /* PANIO_PIN_NONE disables pin wake */
  panio_wake_level_t wake_level;
} panio_sleep_cfg_t;

/* Either source starts a fresh boot. With neither source armed only a reset can wake the board. */
panio_wake_reason_t panio_hal_wake_reason(void);
_Noreturn void panio_hal_deep_sleep(const panio_sleep_cfg_t *cfg);

uint32_t panio_hal_now_ms(void);
uint32_t panio_hal_now_us(void);

/* Replaces any armed alarm. A target that is already due must fire immediately. */
void panio_hal_arm_alarm_ms(uint32_t target_ms);

/* Called and returns with IRQs masked. An IRQ raised at any point after masking must end the sleep. */
void panio_hal_sleep_until_irq(void);

uint32_t panio_hal_irq_save(void);
void panio_hal_irq_restore(uint32_t state);

/* ---- GPIO ---- */

#ifdef PANIO_ESP32_RGB_LED_PIN
void panio_esp32_configure_pad(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull);
void panio_esp32_configure_rgb(void);

/* A known ordinary pin or input needs no WS2812 driver. */
inline __attribute__((always_inline)) void panio_hal_gpio_configure(
    uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  if (pin == PANIO_ESP32_RGB_LED_PIN && mode == PANIO_GPIO_OUTPUT) panio_esp32_configure_rgb();
  else panio_esp32_configure_pad(pin, mode, pull);
}
#else
void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull);
#endif
bool panio_hal_gpio_read(uint8_t pin);
void panio_hal_gpio_write(uint8_t pin, bool level);
void panio_hal_gpio_toggle(uint8_t pin);
void panio_hal_gpio_watch_edge(uint8_t pin, panio_gpio_edge_t edge);

/* ---- PWM ---- */

panio_err_t panio_hal_pwm_configure(uint8_t pin, uint32_t freq_hz);
void panio_hal_pwm_set_duty_u16(uint8_t pin, uint16_t duty);
void panio_hal_pwm_stop(uint8_t pin);

/* ---- Async operations ----
 * PANIO_OK: started. Buffers and out-pointers must stay valid until the HAL writes the results and
 * pushes exactly one PANIO_EVENT_TASK_WAKE for task_id.
 * Anything else: not started, out-pointers untouched, no wake follows. */

panio_err_t panio_hal_adc_read_async(uint8_t pin, uint8_t task_id, uint16_t *out_value);

panio_err_t panio_hal_i2c_configure(uint8_t bus, uint8_t sda, uint8_t scl, uint32_t freq_hz);
panio_err_t panio_hal_i2c_write_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t tx_len,
                                      uint8_t task_id, panio_err_t *out_err);
panio_err_t panio_hal_i2c_read_async(uint8_t bus, uint8_t addr, uint8_t *rx, uint16_t rx_len,
                                     uint8_t task_id, panio_err_t *out_err);
panio_err_t panio_hal_i2c_write_read_async(uint8_t bus, uint8_t addr, const uint8_t *tx,
                                           uint16_t tx_len, uint8_t *rx, uint16_t rx_len,
                                           uint8_t task_id, panio_err_t *out_err);

/* SPI lengths are size_t: one 240x240 rgb565 frame is 115,200 B.
 * miso and cs accept PANIO_PIN_NONE. */
panio_err_t panio_hal_spi_configure(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck, uint8_t cs,
                                    uint32_t freq_hz, uint8_t mode);
panio_err_t panio_hal_spi_write_async(uint8_t bus, const uint8_t *tx, size_t len, uint8_t task_id,
                                      panio_err_t *out_err);
panio_err_t panio_hal_spi_transfer_async(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                         uint8_t task_id, panio_err_t *out_err);

/* uart_read completes as soon as at least one byte is available; out_len <= cap. */
panio_err_t panio_hal_uart_configure(uint8_t bus, uint8_t tx, uint8_t rx, uint32_t baud);
panio_err_t panio_hal_uart_write_async(uint8_t bus, const uint8_t *tx, uint16_t tx_len,
                                       uint8_t task_id, panio_err_t *out_err);
panio_err_t panio_hal_uart_read_async(uint8_t bus, uint8_t *rx, uint16_t cap, uint16_t *out_len,
                                      uint8_t task_id, panio_err_t *out_err);
void panio_hal_uart_log(const char *msg);

#ifdef __AVR__
#include <avr/pgmspace.h>
void panio_hal_uart_log_p(PGM_P msg);
#define PANIO_LOG_LIT(s) panio_hal_uart_log_p(PSTR(s))
#ifndef PANIO_STR
#define PANIO_STR(s) PSTR(s)
#endif
#define PANIO_PROGMEM PROGMEM
#define PANIO_READ_U8(p) pgm_read_byte(p)
#define PANIO_READ_FLASH(to, from, size) memcpy_P(to, from, size)
#else
#define PANIO_LOG_LIT(s) panio_hal_uart_log(s)
#ifndef PANIO_STR
#define PANIO_STR(s) (s)
#endif
#define PANIO_PROGMEM
#define PANIO_READ_U8(p) (*(const uint8_t *)(p))
#define PANIO_READ_FLASH(to, from, size) memcpy(to, from, size)
#endif

panio_err_t panio_hal_neopixel_write_async(uint8_t pin, const uint8_t *buf, uint16_t len,
                                           panio_neopixel_order_t order, uint8_t task_id);

/* ---- Wi-Fi station & HTTP client ----
 * One connect or request is in flight at a time; starting another returns PANIO_ERR_BUSY. A request
 * without a link completes with PANIO_WIFI_DISCONNECTED. Every link change pushes one
 * PANIO_EVENT_WIFI. */

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
typedef enum {
  PANIO_WIFI_OK = 0,
  PANIO_WIFI_AUTH_FAILED,
  PANIO_WIFI_NOT_FOUND,
  PANIO_WIFI_TIMEOUT,
  PANIO_WIFI_DISCONNECTED,
  PANIO_WIFI_DNS_FAILED,
  PANIO_WIFI_CONNECT_FAILED,
  PANIO_WIFI_TLS_UNSUPPORTED,
  PANIO_WIFI_BUFFER_OVERFLOW,
  PANIO_WIFI_BUSY,
  PANIO_WIFI_IO_ERROR
} panio_wifi_err_t;

typedef enum { PANIO_HTTP_GET = 0, PANIO_HTTP_POST = 1 } panio_http_method_t;

/* An empty password joins an open network. */
panio_err_t panio_hal_wifi_connect_async(const char *ssid, const char *password, uint8_t task_id,
                                         panio_wifi_err_t *out_err);
void panio_hal_wifi_disconnect(void);
void panio_hal_wifi_set_power_save(bool enabled);
bool panio_hal_wifi_is_connected(void);
/* In dBm; 0 while disconnected. */
int8_t panio_hal_wifi_rssi(void);
/* Static NUL-terminated "x.x.x.x"; "0.0.0.0" while disconnected. */
const char *panio_hal_wifi_ip(void);

/* body and content_type may be NULL. rx_cap is at least 1 and includes the NUL that always ends
 * rx_buf; out_len does not. A longer body is cut and completes with PANIO_WIFI_BUFFER_OVERFLOW.
 * Without a response, out_status and out_len are 0. */
panio_err_t panio_hal_wifi_http_async(panio_http_method_t method, const char *url, const char *body,
                                      const char *content_type, char *rx_buf, uint16_t rx_cap,
                                      uint16_t *out_status, uint16_t *out_len, uint8_t task_id,
                                      panio_wifi_err_t *out_err);

/* Empty password starts an open AP; otherwise 8..63 UTF-8 bytes (WPA2-PSK).
 * channel 0 picks default (1); valid range 1..13. */
panio_err_t panio_hal_wifi_start_ap_async(const char *ssid, const char *password, uint8_t channel,
                                          uint8_t task_id, panio_wifi_err_t *out_err);
void panio_hal_wifi_stop_ap(void);
bool panio_hal_wifi_is_ap_active(void);
/* Static NUL-terminated "x.x.x.x"; "0.0.0.0" while AP is stopped. */
const char *panio_hal_wifi_ap_ip(void);
#endif

/* ---- UDP ---- */

#if (defined(PANIO_USE_UDP) && PANIO_USE_UDP) || (defined(PANIO_USE_HTTP) && PANIO_USE_HTTP)
#define PANIO_UDP_MAX_SLOTS 4
#endif

#if defined(PANIO_USE_UDP) && PANIO_USE_UDP
#define PANIO_UDP_MAX_QUEUE 8
#define PANIO_UDP_MAX_PACKET 1472
#define PANIO_UDP_NO_TIMEOUT UINT32_MAX

typedef enum {
  PANIO_UDP_OK = 0,
  PANIO_UDP_CLOSED,
  PANIO_UDP_TIMEOUT,
  PANIO_UDP_BUFFER_OVERFLOW,
  PANIO_UDP_INVALID_ADDR,
  PANIO_UDP_IO_ERROR
} panio_udp_err_t;

/* rx_storage holds max_packet * queue_depth bytes until close. A full queue drops new arrivals. */
panio_err_t panio_hal_udp_bind(uint8_t slot, uint16_t port, uint8_t *rx_storage,
                               uint16_t max_packet, uint8_t queue_depth, uint16_t *out_port);
void panio_hal_udp_close(uint8_t slot);
bool panio_hal_udp_is_open(uint8_t slot);
uint16_t panio_hal_udp_port(uint8_t slot);
panio_err_t panio_hal_udp_send_async(uint8_t slot, const char *ip, uint16_t port,
                                     const uint8_t *data, uint16_t len, uint8_t task_id,
                                     panio_udp_err_t *out_err);
/* One reader per slot. Overflow consumes the packet and reports the prefix copied into buf. */
panio_err_t panio_hal_udp_recv_async(uint8_t slot, uint8_t *buf, uint16_t cap,
                                     uint32_t timeout_ms, uint16_t *out_len,
                                     char out_ip[16], uint16_t *out_port,
                                     uint8_t task_id, panio_udp_err_t *out_err);
#endif

/* ---- TCP server (HTTP / WebSocket) ---- */

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP
#define PANIO_TCP_MAX_SLOTS 8
#define PANIO_TCP_NO_TIMEOUT UINT32_MAX

#define PANIO_TCP_SEND_COPY 0u
#define PANIO_TCP_SEND_STATIC (1u << 0)
#define PANIO_TCP_SEND_MORE (1u << 1)

typedef enum {
  PANIO_TCP_OK = 0,
  PANIO_TCP_CLOSED,
  PANIO_TCP_TIMEOUT,
  PANIO_TCP_IO_ERROR
} panio_tcp_err_t;

panio_err_t panio_hal_tcp_listen(uint16_t port, uint8_t max_conns);
void panio_hal_tcp_stop(void);
uint16_t panio_hal_tcp_port(void);

panio_err_t panio_hal_tcp_accept_async(uint8_t slot, uint8_t task_id, panio_tcp_err_t *out_err);
panio_err_t panio_hal_tcp_recv_async(uint8_t slot, uint8_t *buf, uint16_t cap, uint32_t timeout_ms,
                                     uint16_t *out_len, uint8_t task_id, panio_tcp_err_t *out_err);
panio_err_t panio_hal_tcp_send_async(uint8_t slot, const uint8_t *data, uint16_t len, uint8_t flags,
                                     uint8_t task_id, panio_tcp_err_t *out_err);
void panio_hal_tcp_close(uint8_t slot);
bool panio_hal_tcp_is_open(uint8_t slot);
#endif

/* ---- BLE GATT server ----
 * The HAL owns the characteristic values, initially empty. Every link change pushes one
 * PANIO_EVENT_BLE. A central write always updates the value. Only FIFO characteristics reserve
 * payloads for their events. A full RX or ISR ring drops the newest queued write. */

#if (defined(PANIO_USE_BLE) && PANIO_USE_BLE) || \
    (defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL)
typedef enum {
  PANIO_BLE_OK = 0,
  PANIO_BLE_INIT_FAILED,
  PANIO_BLE_BUSY,
  PANIO_BLE_NOT_CONNECTED,
  PANIO_BLE_INVALID_UUID,
  PANIO_BLE_BUFFER_OVERFLOW,
  PANIO_BLE_IO_ERROR
} panio_ble_err_t;
#endif

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
#define PANIO_BLE_MAX_LENGTH 244
#define PANIO_BLE_VALUE_BYTES 1024
#define PANIO_BLE_RX_RING_BYTES 1024

typedef enum {
  PANIO_BLE_PROP_READ = 1,
  PANIO_BLE_PROP_WRITE = 2,
  PANIO_BLE_PROP_NOTIFY = 4,
  PANIO_BLE_PROP_WRITE_FIFO = 8 /* Consumer calls take_write once per event. */
} panio_ble_prop_t;

typedef struct {
  const char *service_uuid;
  const char *uuid;
  uint8_t props; /* panio_ble_prop_t bits */
  uint16_t max_len;
} panio_ble_char_def_t;

/* A characteristic's id is its index in chars. name and chars must stay valid for good. A rejected
 * configuration is reported by panio_hal_ble_start_adv_async. */
void panio_hal_ble_configure(const char *name, const panio_ble_char_def_t *chars,
                             uint8_t char_count);
panio_err_t panio_hal_ble_start_adv_async(uint8_t task_id, panio_ble_err_t *out_err);
void panio_hal_ble_stop_adv(void);
bool panio_hal_ble_is_connected(void);

/* Both copy with IRQs masked. write cuts data at max_len and, with notify, notifies a subscribed
 * central. read returns the number of bytes stored in out, at most cap, without a NUL. */
void panio_hal_ble_char_write(uint8_t char_id, const uint8_t *data, uint16_t len, bool notify);
uint16_t panio_hal_ble_char_read(uint8_t char_id, uint8_t *out, uint16_t cap);
/* Pops the oldest central write for char_id, returning the number of bytes copied up to cap.
 * Falls back to panio_hal_ble_char_read when no write is queued for this characteristic. */
uint16_t panio_hal_ble_char_take_write(uint8_t char_id, uint8_t *out, uint16_t cap);

#ifdef PANIO_BLE_RX_IMPLEMENTATION
#define BLE_RX_HEADER 3

static bool ble_values_fit(const panio_ble_char_def_t *chars, uint8_t count) {
  size_t total = 0;
  for (uint8_t i = 0; i < count; i++) {
    if (chars[i].max_len == 0 || chars[i].max_len > PANIO_BLE_MAX_LENGTH) return false;
    total += chars[i].max_len;
  }
  return total <= PANIO_BLE_VALUE_BYTES;
}

typedef struct {
  uint8_t bytes[PANIO_BLE_RX_RING_BYTES];
  uint16_t head;
  uint16_t used;
  uint16_t fifo_mask;
} panio_ble_rx_t;

static panio_ble_rx_t ble_rx;

static void panio_ble_rx_reset(const panio_ble_char_def_t *chars, uint8_t count) {
  uint16_t mask = 0;
  for (uint8_t i = 0; i < count && i < 16; i++) {
    if (chars[i].props & PANIO_BLE_PROP_WRITE_FIFO) mask |= (uint16_t)(1u << i);
  }
  uint32_t irq = panio_hal_irq_save();
  ble_rx.head = 0;
  ble_rx.used = 0;
  ble_rx.fifo_mask = mask;
  panio_hal_irq_restore(irq);
}

static uint8_t *ble_rx_at(uint16_t offset) {
  return &ble_rx.bytes[(ble_rx.head + offset) % PANIO_BLE_RX_RING_BYTES];
}

static void ble_rx_append(uint8_t char_id, const uint8_t *data, uint16_t len) {
  uint16_t tail = ble_rx.used;
  *ble_rx_at(tail) = char_id;
  *ble_rx_at(tail + 1) = (uint8_t)len;
  *ble_rx_at(tail + 2) = (uint8_t)(len >> 8);
  for (uint16_t i = 0; i < len; i++) *ble_rx_at(tail + BLE_RX_HEADER + i) = data[i];
  ble_rx.used += BLE_RX_HEADER + len;
}

/* The caller holds the same IRQ lock as the GATT update. */
static bool panio_ble_rx_push(uint8_t char_id, const uint8_t *data, uint16_t len) {
  panio_isr_event_t event = {.type = PANIO_EVENT_BLE_WRITE, .id = char_id, .arg0 = len};
  if (char_id >= 16 || (ble_rx.fifo_mask & (uint16_t)(1u << char_id)) == 0)
    return panio_rt_isr_push(event);
  uint16_t tail = ble_rx.used;
  if (tail + BLE_RX_HEADER + len > PANIO_BLE_RX_RING_BYTES) return false;
  ble_rx_append(char_id, data, len);
  if (panio_rt_isr_push(event)) return true;
  ble_rx.used = tail;
  return false;
}

/* Usually offset is zero. For out-of-order takes move only the skipped frames. */
static void ble_rx_remove(uint16_t offset, uint16_t size) {
  while (offset > 0) {
    offset--;
    *ble_rx_at(offset + size) = *ble_rx_at(offset);
  }
  ble_rx.head = (ble_rx.head + size) % PANIO_BLE_RX_RING_BYTES;
  ble_rx.used -= size;
}

static uint16_t ble_rx_take(uint8_t char_id, uint8_t *out, uint16_t cap) {
  uint16_t offset = 0;
  while (offset < ble_rx.used) {
    uint16_t len = *ble_rx_at(offset + 1) | (uint16_t)*ble_rx_at(offset + 2) << 8;
    if (*ble_rx_at(offset) != char_id) {
      offset += BLE_RX_HEADER + len;
      continue;
    }
    uint16_t copied = len < cap ? len : cap;
    for (uint16_t i = 0; i < copied; i++) out[i] = *ble_rx_at(offset + BLE_RX_HEADER + i);
    ble_rx_remove(offset, BLE_RX_HEADER + len);
    return copied;
  }
  return cap > 0 ? panio_hal_ble_char_read(char_id, out, cap) : 0;
}

uint16_t panio_hal_ble_char_take_write(uint8_t char_id, uint8_t *out, uint16_t cap) {
  uint32_t irq = panio_hal_irq_save();
  uint16_t copied = ble_rx_take(char_id, out, out != NULL ? cap : 0);
  panio_hal_irq_restore(irq);
  return copied;
}
#endif
#endif

#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER
#define PANIO_STEPPER_MAX_SLOTS 4
panio_err_t panio_hal_stepper_configure(uint8_t slot, uint8_t step_pin, uint8_t dir_pin,
                                        uint8_t enable_pin, bool invert_dir, bool invert_enable);
void panio_hal_stepper_set_enabled(uint8_t slot, bool enabled);
int32_t panio_hal_stepper_position(uint8_t slot);
void panio_hal_stepper_set_position(uint8_t slot, int32_t pos);
panio_err_t panio_hal_stepper_move_async(uint8_t slot, int32_t delta_steps, uint32_t max_speed_sps,
                                         uint32_t accel_sps2, uint8_t task_id, panio_err_t *out_err);
void panio_hal_stepper_stop(uint8_t slot, bool smooth);
#endif

#if defined(PANIO_USE_PSRAM) && PANIO_USE_PSRAM
void *panio_hal_psram_alloc(size_t bytes);
void panio_hal_psram_free(void *ptr);
size_t panio_hal_psram_free_bytes(void);
#endif

#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
typedef enum {
  PANIO_CAM_FMT_JPEG = 0,
  PANIO_CAM_FMT_RGB565 = 1,
  PANIO_CAM_FMT_GRAY8 = 2
} panio_cam_format_t;

typedef struct {
  uint8_t xclk, siod, sioc, vsync, href, pclk, pwdn, reset;
  uint8_t data[8];
  uint16_t width, height;
  panio_cam_format_t format;
  uint8_t jpeg_quality;
  uint32_t xclk_hz;
  bool use_psram;
} panio_cam_cfg_t;

panio_err_t panio_hal_camera_init(const panio_cam_cfg_t *cfg);
void panio_hal_camera_deinit(void);
panio_err_t panio_hal_camera_capture_async(uint8_t *dst, size_t cap, size_t *out_len,
                                          uint16_t *out_w, uint16_t *out_h, uint8_t task_id,
                                          panio_err_t *out_err);
/* IDs 0..5 are hmirror, vflip, quality, brightness, contrast and saturation. */
panio_err_t panio_hal_camera_set_control(uint8_t control_id, int32_t value);
#endif

#if defined(PANIO_USE_SD) && PANIO_USE_SD
typedef enum {
  PANIO_SD_OK_ERR = 0,
  PANIO_SD_NO_CARD,
  PANIO_SD_NOT_MOUNTED,
  PANIO_SD_NOT_FOUND,
  PANIO_SD_EXISTS,
  PANIO_SD_NO_SPACE,
  PANIO_SD_BUFFER_OVERFLOW,
  PANIO_SD_IO_ERROR,
  PANIO_SD_INVALID
} panio_sd_fs_err_t;

typedef struct {
  bool sdmmc;
  uint8_t bus;
  uint8_t sck, mosi, miso, cs;
  uint8_t cmd, clk, d0;
  uint32_t freq_hz;
} panio_sd_cfg_t;

panio_err_t panio_hal_sd_mount_async(const panio_sd_cfg_t *cfg, uint8_t task_id,
                                     panio_sd_fs_err_t *out_err);
void panio_hal_sd_unmount(void);
bool panio_hal_sd_is_mounted(void);
panio_err_t panio_hal_sd_read_async(const char *path, uint32_t offset, uint8_t *buf, size_t cap,
                                    size_t *out_len, uint8_t task_id, panio_sd_fs_err_t *out_err);
panio_err_t panio_hal_sd_write_async(const char *path, const uint8_t *data, size_t len, bool append,
                                     uint8_t task_id, panio_sd_fs_err_t *out_err);
panio_err_t panio_hal_sd_remove_async(const char *path, uint8_t task_id, panio_sd_fs_err_t *out_err);
panio_err_t panio_hal_sd_stat_async(const char *path, uint32_t *out_size, bool *out_is_dir,
                                    uint8_t task_id, panio_sd_fs_err_t *out_err);
panio_err_t panio_hal_sd_mkdir_async(const char *path, uint8_t task_id, panio_sd_fs_err_t *out_err);
#endif

#if defined(PANIO_USE_PULSE) && PANIO_USE_PULSE
/* Each word packs (level << 15) | (ticks & 0x7fff), as in panio_pulse_proto.h. */
panio_err_t panio_hal_pulse_tx_async(uint8_t pin, uint32_t tick_hz, uint32_t carrier_hz,
                                     bool idle_level, const uint16_t *pulses, uint16_t count,
                                     uint8_t task_id, panio_err_t *out_err);
panio_err_t panio_hal_pulse_rx_async(uint8_t pin, uint32_t tick_hz, bool idle_level,
                                     uint16_t idle_ticks, uint32_t timeout_ms, uint16_t *out_pulses,
                                     uint16_t cap, uint16_t *out_count, uint8_t task_id,
                                     panio_err_t *out_err);
panio_err_t panio_hal_pulse_tx_rx_async(uint8_t pin, uint32_t tick_hz, bool idle_level,
                                        const uint16_t *tx_pulses, uint16_t tx_count,
                                        uint16_t rx_idle_ticks, uint32_t rx_timeout_ms,
                                        uint16_t *rx_pulses, uint16_t rx_cap, uint16_t *out_rx_count,
                                        uint8_t task_id, panio_err_t *out_err);
#endif

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
typedef struct {
  uint8_t addr[6];
  uint8_t addr_type;
  int8_t rssi;
  char name[32];
} panio_ble_scan_result_t;

panio_err_t panio_hal_ble_scan_async(uint32_t duration_ms, panio_ble_scan_result_t *out_results,
                                     uint8_t cap, uint8_t *out_count, uint8_t task_id,
                                     panio_ble_err_t *out_err);
panio_err_t panio_hal_ble_connect_async(const uint8_t addr[6], uint8_t addr_type, uint32_t timeout_ms,
                                        uint8_t task_id, panio_ble_err_t *out_err);
void panio_hal_ble_disconnect_central(void);
bool panio_hal_ble_central_is_connected(void);
panio_err_t panio_hal_ble_gatt_read_async(const char *service_uuid, const char *char_uuid,
                                          uint8_t *buf, uint16_t cap, uint16_t *out_len,
                                          uint8_t task_id, panio_ble_err_t *out_err);
panio_err_t panio_hal_ble_gatt_write_async(const char *service_uuid, const char *char_uuid,
                                           const uint8_t *data, uint16_t len, bool with_response,
                                           uint8_t task_id, panio_ble_err_t *out_err);
panio_err_t panio_hal_ble_gatt_subscribe_async(const char *service_uuid, const char *char_uuid,
                                               uint8_t *buf, uint16_t cap, uint16_t *out_len,
                                               uint32_t timeout_ms, uint8_t task_id,
                                               panio_ble_err_t *out_err);
#endif

#if defined(PANIO_USE_AUDIO) && PANIO_USE_AUDIO
typedef enum {
  PANIO_AUDIO_I2S_TX = 0,
  PANIO_AUDIO_I2S_RX = 1,
  PANIO_AUDIO_PDM_RX = 2
} panio_audio_mode_t;

typedef struct {
  panio_audio_mode_t mode;
  uint32_t sample_rate_hz;
  uint8_t channels;
  uint8_t clk_pin;
  uint8_t ws_pin;
  uint8_t data_pin;
} panio_audio_cfg_t;

panio_err_t panio_hal_audio_open(uint8_t slot, const panio_audio_cfg_t *cfg);
void panio_hal_audio_close(uint8_t slot);
panio_err_t panio_hal_audio_read_async(uint8_t slot, int16_t *samples, uint16_t count,
                                       uint8_t task_id, panio_err_t *out_err);
panio_err_t panio_hal_audio_write_async(uint8_t slot, const int16_t *samples, uint16_t count,
                                        uint8_t task_id, panio_err_t *out_err);
#endif

/* ---- Dual-core ---- */

#if PANIO_CORES > 1
void panio_hal_core1_launch(void (*entry)(void));
/* Raises an IRQ on target_core so that a pending or upcoming sleep_until_irq there returns. */
void panio_hal_core_notify(uint8_t target_core);
uint8_t panio_hal_core_id(void);
#endif

#endif
