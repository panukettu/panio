/* DVP cameras over Espressif's esp32-camera driver, on ESP32 and ESP32-S3.
 *
 * The driver fills its frame buffers in the background and configures the sensor over I2C port 1.
 * A worker task, which lives as long as the camera is open, waits for a frame and copies it. */

#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA

#include "hal_esp32_internal.h"

#include <string.h>
#include <sys/lock.h>

#include "driver/gpio.h"
#include "esp_camera.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define CAMERA_STACK 4096
#define CAMERA_PRIORITY 10 /* like the other I/O workers, above the executors */
#define MAX_QUALITY 63

typedef enum { CAMERA_CLOSED, CAMERA_OPEN, CAMERA_CLOSING } camera_state_t;

/* Guards the camera and its request. Copying a frame and waiting for the worker need no lock: a
 * busy request and a closing camera already keep everyone else out. */
static _lock_t camera_lock;

static struct {
  camera_state_t state;
  bool single_buffer;
  _Atomic(TaskHandle_t) worker;
} camera;

typedef struct {
  bool busy;
  uint8_t core;
  uint8_t task_id;
  uint8_t *dst;
  size_t cap;
  size_t *out_len;
  uint16_t *out_w;
  uint16_t *out_h;
  panio_err_t *out_err;
} request_t;

static request_t request;

/* ---- Clock of the sensor ---- */

static ledc_timer_t xclk_timer;
static ledc_channel_t xclk_channel;

#if CONFIG_IDF_TARGET_ESP32

/* LEDC makes the clock. PWM pins take channels from 0 up and timers from 3 down. */
static bool reserve_xclk(void) {
  for (int timer = 0; timer < LEDC_TIMER_MAX; timer++) {
    for (int channel = 0; channel < LEDC_CHANNEL_MAX; channel++) {
      xclk_timer = (ledc_timer_t)timer;
      xclk_channel = (ledc_channel_t)channel;
      if (panio_esp32_ledc_reserve(LEDC_LOW_SPEED_MODE, xclk_timer, xclk_channel)) return true;
    }
  }
  return false;
}

/* A module with its own crystal needs no clock. Releasing LEDC_CHANNEL_MAX has no effect. */
static bool claim_xclk(uint8_t pin) {
  if (pin != PANIO_PIN_NONE) return reserve_xclk();
  xclk_channel = LEDC_CHANNEL_MAX;
  return true;
}

static void release_xclk(void) {
  panio_esp32_ledc_release(LEDC_LOW_SPEED_MODE, xclk_timer, xclk_channel);
}

/* The driver would install the shared GPIO service as IRAM-only, which the handlers of
 * panio_hal_gpio_watch_edge are not. It accepts a service that exists. */
static void prepare_vsync(void) { gpio_install_isr_service(0); }

#else

/* The LCD_CAM peripheral makes the clock and takes VSYNC itself. */
static bool claim_xclk(uint8_t pin) { return (void)pin, true; }
static void release_xclk(void) {}
static void prepare_vsync(void) {}

#endif

/* ---- Configuration ---- */

static bool has_psram(void) {
#if defined(PANIO_USE_PSRAM) && PANIO_USE_PSRAM
  return panio_hal_psram_free_bytes() > 0;
#else
  return false;
#endif
}

static framesize_t frame_size_of(uint16_t width, uint16_t height) {
  static const framesize_t sizes[] = {
      FRAMESIZE_QQVGA, FRAMESIZE_QVGA, FRAMESIZE_CIF, FRAMESIZE_HVGA, FRAMESIZE_VGA,
      FRAMESIZE_SVGA,  FRAMESIZE_XGA,  FRAMESIZE_HD,  FRAMESIZE_SXGA, FRAMESIZE_UXGA,
  };
  for (size_t i = 0; i < sizeof sizes / sizeof *sizes; i++) {
    const resolution_info_t *size = &resolution[sizes[i]];
    if (size->width == width && size->height == height) return sizes[i];
  }
  return FRAMESIZE_INVALID;
}

static pixformat_t pixel_format_of(panio_cam_format_t format) {
  if (format == PANIO_CAM_FMT_RGB565) return PIXFORMAT_RGB565;
  return format == PANIO_CAM_FMT_GRAY8 ? PIXFORMAT_GRAYSCALE : PIXFORMAT_JPEG;
}

static bool pins_ok(const panio_cam_cfg_t *cfg) {
  const uint8_t inputs[] = {cfg->vsync, cfg->href, cfg->pclk};
  const uint8_t outputs[] = {cfg->siod, cfg->sioc, cfg->xclk, cfg->pwdn, cfg->reset};
  if (cfg->siod == PANIO_PIN_NONE || cfg->sioc == PANIO_PIN_NONE) return false;
  for (size_t i = 0; i < sizeof inputs; i++) {
    if (inputs[i] >= GPIO_NUM_MAX || !GPIO_IS_VALID_GPIO(inputs[i])) return false;
  }
  for (size_t i = 0; i < sizeof cfg->data; i++) {
    if (cfg->data[i] >= GPIO_NUM_MAX || !GPIO_IS_VALID_GPIO(cfg->data[i])) return false;
  }
  for (size_t i = 0; i < sizeof outputs; i++) {
    if (outputs[i] == PANIO_PIN_NONE) continue;
    if (outputs[i] >= GPIO_NUM_MAX || !GPIO_IS_VALID_OUTPUT_GPIO(outputs[i])) return false;
  }
  return true;
}

static bool config_ok(const panio_cam_cfg_t *cfg) {
  if (cfg == NULL || !pins_ok(cfg)) return false;
  if (frame_size_of(cfg->width, cfg->height) == FRAMESIZE_INVALID) return false;
  if (cfg->format > PANIO_CAM_FMT_GRAY8 || cfg->jpeg_quality > MAX_QUALITY) return false;
  return !cfg->use_psram || has_psram();
}

static int optional_pin(uint8_t pin) { return pin == PANIO_PIN_NONE ? -1 : pin; }

static camera_config_t driver_config(const panio_cam_cfg_t *cfg) {
  return (camera_config_t){
      .pin_pwdn = optional_pin(cfg->pwdn),
      .pin_reset = optional_pin(cfg->reset),
      .pin_xclk = optional_pin(cfg->xclk),
      .pin_sccb_sda = cfg->siod,
      .pin_sccb_scl = cfg->sioc,
      .pin_d7 = cfg->data[7],
      .pin_d6 = cfg->data[6],
      .pin_d5 = cfg->data[5],
      .pin_d4 = cfg->data[4],
      .pin_d3 = cfg->data[3],
      .pin_d2 = cfg->data[2],
      .pin_d1 = cfg->data[1],
      .pin_d0 = cfg->data[0],
      .pin_vsync = cfg->vsync,
      .pin_href = cfg->href,
      .pin_pclk = cfg->pclk,
      .xclk_freq_hz = (int)cfg->xclk_hz,
      .ledc_timer = xclk_timer,
      .ledc_channel = xclk_channel,
      .pixel_format = pixel_format_of(cfg->format),
      .frame_size = frame_size_of(cfg->width, cfg->height),
      .jpeg_quality = cfg->jpeg_quality,
      .fb_count = cfg->use_psram ? 2 : 1,
      .fb_location = cfg->use_psram ? CAMERA_FB_IN_PSRAM : CAMERA_FB_IN_DRAM,
      .grab_mode = cfg->use_psram ? CAMERA_GRAB_LATEST : CAMERA_GRAB_WHEN_EMPTY,
  };
}

static panio_err_t camera_error(esp_err_t err) {
  switch (err) {
    case ESP_OK:
      return PANIO_OK;
    case ESP_ERR_NOT_FOUND:
    case ESP_ERR_CAMERA_NOT_DETECTED:
      return PANIO_ERR_NACK;
    case ESP_ERR_INVALID_ARG:
    case ESP_ERR_NOT_SUPPORTED:
    case ESP_ERR_CAMERA_NOT_SUPPORTED:
      return PANIO_ERR_INVALID;
    default:
      return PANIO_ERR_BUS;
  }
}

/* ---- Capture worker ---- */

/* A lone buffer still holds the frame that followed the previous capture, however long ago. */
static camera_fb_t *next_frame(void) {
  if (camera.single_buffer && esp_camera_available_frames()) {
    camera_fb_t *stale = esp_camera_fb_get();
    if (stale != NULL) esp_camera_fb_return(stale);
  }
  return esp_camera_fb_get();
}

/* An overrun still reports the length that the buffer would have needed. */
static panio_err_t copy_frame(void) {
  camera_fb_t *frame = next_frame();
  if (frame == NULL) return PANIO_ERR_TIMEOUT;
  bool fits = frame->len <= request.cap;
  if (fits) memcpy(request.dst, frame->buf, frame->len);
  *request.out_len = frame->len;
  *request.out_w = (uint16_t)frame->width;
  *request.out_h = (uint16_t)frame->height;
  esp_camera_fb_return(frame);
  return fits ? PANIO_OK : PANIO_ERR_OVERRUN;
}

static void finish_request(panio_err_t err) {
  _lock_acquire(&camera_lock);
  uint8_t core = request.core;
  uint8_t task_id = request.task_id;
  if (request.out_err != NULL) *request.out_err = err;
  request.busy = false;
  _lock_release(&camera_lock);
  panio_esp32_push(core, (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
}

/* Ends by itself, because deleting it from outside could interrupt it while it holds a lock. An
 * accepted capture completes first, so that its task wakes. */
static void camera_worker(void *context) {
  (void)context;
  bool closing = false;
  while (!closing) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    _lock_acquire(&camera_lock);
    bool requested = request.busy;
    closing = camera.state == CAMERA_CLOSING;
    _lock_release(&camera_lock);
    if (requested) finish_request(copy_frame());
  }
  camera.worker = NULL;
  vTaskDelete(NULL);
}

static bool start_worker(void) {
  TaskHandle_t worker;
  if (xTaskCreate(camera_worker, "panio_cam", CAMERA_STACK, NULL, CAMERA_PRIORITY, &worker) !=
      pdPASS)
    return false;
  camera.worker = worker;
  return true;
}

/* The worker may finish a capture first, which the driver ends after 4 s at the latest. */
static bool stop_worker(void) {
  _lock_acquire(&camera_lock);
  bool open = camera.state == CAMERA_OPEN;
  if (open) {
    camera.state = CAMERA_CLOSING;
    xTaskNotifyGive(camera.worker);
  }
  _lock_release(&camera_lock);
  while (open && camera.worker != NULL) vTaskDelay(1);
  return open;
}

/* ---- HAL ---- */

static panio_err_t open_driver(const camera_config_t *config) {
  panio_err_t err = camera_error(esp_camera_init(config));
  if (err != PANIO_OK || start_worker()) return err;
  esp_camera_deinit();
  return PANIO_ERR_BUS;
}

static panio_err_t open_camera(const panio_cam_cfg_t *cfg) {
  if (camera.state != CAMERA_CLOSED) return PANIO_ERR_BUSY;
  if (!config_ok(cfg)) return PANIO_ERR_INVALID;
  if (!panio_esp32_sccb_claim()) return PANIO_ERR_BUSY;
  if (!claim_xclk(cfg->xclk)) {
    panio_esp32_sccb_release();
    return PANIO_ERR_BUSY;
  }
  prepare_vsync();
  camera_config_t config = driver_config(cfg);
  panio_err_t err = open_driver(&config);
  if (err != PANIO_OK) {
    release_xclk();
    panio_esp32_sccb_release();
    return err;
  }
  camera.single_buffer = config.fb_count == 1;
  camera.state = CAMERA_OPEN;
  return PANIO_OK;
}

panio_err_t panio_hal_camera_init(const panio_cam_cfg_t *cfg) {
  _lock_acquire(&camera_lock);
  panio_err_t err = open_camera(cfg);
  _lock_release(&camera_lock);
  return err;
}

void panio_hal_camera_deinit(void) {
  if (!stop_worker()) return;
  _lock_acquire(&camera_lock);
  esp_camera_deinit();
  release_xclk();
  panio_esp32_sccb_release();
  camera.state = CAMERA_CLOSED;
  _lock_release(&camera_lock);
}

static panio_err_t accept(const request_t *capture) {
  if (camera.state != CAMERA_OPEN) return PANIO_ERR_INVALID;
  if (request.busy) return PANIO_ERR_BUSY;
  request = *capture;
  xTaskNotifyGive(camera.worker);
  return PANIO_OK;
}

panio_err_t panio_hal_camera_capture_async(uint8_t *dst, size_t cap, size_t *out_len,
                                           uint16_t *out_w, uint16_t *out_h, uint8_t task_id,
                                           panio_err_t *out_err) {
  const request_t capture = {
      .busy = true,
      .core = panio_hal_core_id(),
      .task_id = task_id,
      .dst = dst,
      .cap = cap,
      .out_len = out_len,
      .out_w = out_w,
      .out_h = out_h,
      .out_err = out_err,
  };
  _lock_acquire(&camera_lock);
  panio_err_t err = accept(&capture);
  _lock_release(&camera_lock);
  return err;
}

typedef int (*control_t)(sensor_t *sensor, int value);

typedef struct {
  control_t set;
  int8_t min;
  int8_t max;
} control_range_t;

static panio_err_t control_sensor(uint8_t control_id, int32_t value) {
  sensor_t *sensor = camera.state == CAMERA_OPEN ? esp_camera_sensor_get() : NULL;
  if (sensor == NULL) return PANIO_ERR_INVALID;
  const control_range_t controls[] = {
      {sensor->set_hmirror, 0, 1},
      {sensor->set_vflip, 0, 1},
      {sensor->set_quality, 0, MAX_QUALITY},
      {sensor->set_brightness, -2, 2},
      {sensor->set_contrast, -2, 2},
      {sensor->set_saturation, -2, 2},
  };
  if (control_id >= sizeof controls / sizeof *controls) return PANIO_ERR_INVALID;
  const control_range_t *control = &controls[control_id];
  if (value < control->min || value > control->max) return PANIO_ERR_INVALID;
  if (control->set == NULL) return PANIO_ERR_INVALID;
  return control->set(sensor, (int)value) == 0 ? PANIO_OK : PANIO_ERR_BUS;
}

panio_err_t panio_hal_camera_set_control(uint8_t control_id, int32_t value) {
  _lock_acquire(&camera_lock);
  panio_err_t err = control_sensor(control_id, value);
  _lock_release(&camera_lock);
  return err;
}

#else

typedef int panio_esp32_camera_unused_t;

#endif
