/* HAL over ESP-IDF 5.5 drivers for ESP32, ESP32-C3, -S3, -C5 and -C6.
 *
 * Each executor is a FreeRTOS task that sleeps on its task notification. I2C, SPI and UART
 * transfers run in one worker task per direction and bus, which blocks on the driver's interrupts;
 * the driver splits transfers, bounces unaligned buffers and reports errors there. Tasks and driver
 * objects are created once, when a peripheral is configured. */

#include "hal_esp32_internal.h"

#include <stdio.h>
#include <sys/lock.h>
#include <unistd.h>

#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "driver/uart.h"
#include "esp_adc/adc_oneshot.h"
#include "esp_log.h"
#include "esp_rom_gpio.h"
#include "esp_rom_uart.h"
#include "esp_sleep.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "soc/gpio_pins.h"
#include "soc/gpio_sig_map.h"
#include "soc/soc_caps.h"
#include "soc/spi_periph.h"

#if (defined(PANIO_USE_WIFI) && PANIO_USE_WIFI) || (defined(PANIO_USE_BLE) && PANIO_USE_BLE)
#include "esp_event.h"
#include "nvs_flash.h"
#endif

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
#include "esp_wifi.h"
#endif

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
#include "esp_bt.h"
#include "nimble/nimble_port.h"
#endif

#define I2C_BUSES SOC_HP_I2C_NUM
#define SPI_BUSES (SOC_SPI_PERIPH_NUM - 1) /* SPI1 serves the flash */
#define UART_BUSES SOC_UART_HP_NUM

#define WORKER_STACK 4096
#define WORKER_PRIORITY 10 /* above the executors, which run at the main task's priority 1 */
#define CORE1_STACK 8192
#define MAX_SLEEP_MS 60000 /* keeps pdMS_TO_TICKS from overflowing */

#define MIN_BUS_HZ 10000
#define I2C_MAX_HZ 800000
#define I2C_TIMEOUT_MARGIN_MS 100
#define SPI_MAX_HZ 80000000
#define SPI_CHUNK 16384 /* the DMA moves at most 32 KB per transaction */
#define UART_RX_BUFFER 256
#define UART_EVENTS 16
#define PWM_CLOCK_HZ 80000000
#define PWM_MAX_BITS 13 /* 100% duty needs one bit less than the counter has */

/* ---- Executors, critical sections & events ---- */

/* owner is task_id + 1, 0 = idle */
typedef struct {
  volatile uint8_t owner;
  uint8_t core;
  panio_err_t *out_err;
} operation_t;

static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t executors[PANIO_CORES];

#if PANIO_CORES > 1

/* Drivers may interrupt on either core. While an event is handed over, the interrupted core poses
 * as the core whose executor must receive it; the lock keeps every ring a single producer. */
static uint8_t posing_as[PANIO_CORES] = {0, 1};

uint8_t panio_hal_core_id(void) { return posing_as[xPortGetCoreID()]; }

#else

static uint8_t posing_as[1];
static uint8_t panio_hal_core_id(void) { return 0; }

#endif

uint32_t panio_hal_irq_save(void) {
  portENTER_CRITICAL_SAFE(&lock);
  return 0;
}

void panio_hal_irq_restore(uint32_t state) {
  (void)state;
  portEXIT_CRITICAL_SAFE(&lock);
}

static void notify(uint8_t core) {
  TaskHandle_t executor = executors[core];
  if (executor == NULL) return;
  if (!xPortInIsrContext()) {
    xTaskNotifyGive(executor);
    return;
  }
  BaseType_t switch_task = pdFALSE;
  vTaskNotifyGiveFromISR(executor, &switch_task);
  portYIELD_FROM_ISR(switch_task);
}

void panio_esp32_push(uint8_t core, panio_isr_event_t event) {
  uint32_t irq = panio_hal_irq_save();
  uint8_t self = (uint8_t)xPortGetCoreID();
  posing_as[self] = core;
  panio_rt_isr_push(event);
  posing_as[self] = self;
  panio_hal_irq_restore(irq);
  notify(core);
}

static void begin(operation_t *op, uint8_t task_id, panio_err_t *out_err) {
  op->core = panio_hal_core_id();
  op->out_err = out_err;
  op->owner = (uint8_t)(task_id + 1);
}

static void complete(operation_t *op, panio_err_t err) {
  uint8_t core = op->core;
  uint8_t task_id = (uint8_t)(op->owner - 1);
  if (op->out_err != NULL) *op->out_err = err;
  op->owner = 0;
  panio_esp32_push(core, (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
}

static bool start_worker(TaskHandle_t *task, TaskFunction_t entry, void *context) {
  if (*task != NULL) return true;
  return xTaskCreate(entry, "panio_io", WORKER_STACK, context, WORKER_PRIORITY, task) == pdPASS;
}

/* ---- Clock & sleep ---- */

static uint32_t alarm_ms[PANIO_CORES];
static bool alarm_armed[PANIO_CORES];

uint32_t panio_hal_now_ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }
uint32_t panio_hal_now_us(void) { return (uint32_t)esp_timer_get_time(); }

void panio_hal_arm_alarm_ms(uint32_t target_ms) {
  uint8_t core = panio_hal_core_id();
  alarm_ms[core] = target_ms;
  alarm_armed[core] = true;
}

static TickType_t sleep_ticks(uint8_t core) {
  if (!alarm_armed[core]) return portMAX_DELAY;
  int32_t delay_ms = (int32_t)(alarm_ms[core] - panio_hal_now_ms());
  if (delay_ms <= 0) {
    alarm_armed[core] = false;
    return 0;
  }
  TickType_t ticks = pdMS_TO_TICKS((uint32_t)(delay_ms < MAX_SLEEP_MS ? delay_ms : MAX_SLEEP_MS));
  return ticks > 0 ? ticks : 1;
}

/* The critical section ends before blocking, so that the idle task runs and feeds the watchdog.
 * An event in between leaves the notification set, and the take returns at once. */
void panio_hal_sleep_until_irq(void) {
  TickType_t ticks = sleep_ticks(panio_hal_core_id());
  portEXIT_CRITICAL(&lock);
  ulTaskNotifyTake(pdTRUE, ticks);
  portENTER_CRITICAL(&lock);
}

/* ---- Pins ---- */

/* The IDF macros shift by the pin number, which PANIO_PIN_NONE would overflow. */
static bool available_pin(uint8_t pin) {
#ifdef PANIO_ESP32_POWER_HOLD_PIN
  if (pin == PANIO_ESP32_POWER_HOLD_PIN) return false;
#endif
  return pin < GPIO_NUM_MAX;
}

static bool is_gpio(uint8_t pin) { return available_pin(pin) && GPIO_IS_VALID_GPIO(pin); }
static bool is_output(uint8_t pin) { return available_pin(pin) && GPIO_IS_VALID_OUTPUT_GPIO(pin); }

/* ---- WS2812 over RMT ---- */

#define RMT_HZ 10000000
static const rmt_symbol_word_t ws2812_zero = {
    .duration0 = 3, .level0 = 1, .duration1 = 9, .level1 = 0};
static const rmt_symbol_word_t ws2812_one = {
    .duration0 = 7, .level0 = 1, .duration1 = 6, .level1 = 0};
static const rmt_symbol_word_t ws2812_latch = {
    .duration0 = 1500, .level0 = 0, .duration1 = 1500, .level1 = 0};

typedef struct {
  rmt_channel_handle_t channel; /* NULL = closed */
  rmt_encoder_handle_t encoder;
  panio_neopixel_order_t order;
  uint8_t pin;
} ws2812_t;

static uint8_t ws2812_stride(panio_neopixel_order_t order) {
  return order >= PANIO_NEOPIXEL_GRBW ? 4 : 3;
}

/* Pixels are stored red first; swaps red and green for the orders that send green first. */
static size_t ws2812_source(panio_neopixel_order_t order, size_t index) {
  size_t channel = index % ws2812_stride(order);
  bool green_first = order == PANIO_NEOPIXEL_GRB || order == PANIO_NEOPIXEL_GRBW;
  if (!green_first || channel > 1) return index;
  return channel == 0 ? index + 1 : index - 1;
}

static size_t ws2812_encode(const void *data, size_t size, size_t written, size_t available,
                            rmt_symbol_word_t *symbols, bool *done, void *context) {
  const ws2812_t *strip = context;
  size_t index = written / 8;
  if (available < 8) return 0;
  if (index == size) {
    symbols[0] = ws2812_latch;
    *done = true;
    return 1;
  }
  uint8_t byte = ((const uint8_t *)data)[ws2812_source(strip->order, index)];
  for (uint8_t bit = 0; bit < 8; bit++)
    symbols[bit] = byte & (0x80 >> bit) ? ws2812_one : ws2812_zero;
  return 8;
}

esp_err_t panio_esp32_rmt_tx_acquire(const rmt_tx_channel_config_t *config,
                                      rmt_channel_handle_t *out) {
  return rmt_new_tx_channel(config, out);
}

void panio_esp32_rmt_tx_release(rmt_channel_handle_t channel) {
  rmt_disable(channel);
  rmt_del_channel(channel);
}

/* The driver leaves the pin floating, where noise could pass for data. */
static void ws2812_hold_low(uint8_t pin) {
  gpio_set_level((gpio_num_t)pin, 0);
  gpio_set_direction((gpio_num_t)pin, GPIO_MODE_OUTPUT);
  esp_rom_gpio_connect_out_signal(pin, SIG_GPIO_OUT_IDX, false, false);
}

static void ws2812_close(ws2812_t *strip) {
  panio_esp32_rmt_tx_release(strip->channel);
  ws2812_hold_low(strip->pin);
  rmt_del_encoder(strip->encoder);
  strip->channel = NULL;
}

static bool ws2812_open(ws2812_t *strip, uint8_t pin) {
  rmt_tx_channel_config_t channel = {
      .gpio_num = (gpio_num_t)pin,
      .clk_src = RMT_CLK_SRC_DEFAULT,
      .resolution_hz = RMT_HZ,
      .mem_block_symbols = SOC_RMT_MEM_WORDS_PER_CHANNEL,
      .trans_queue_depth = 1,
  };
  rmt_simple_encoder_config_t encoder = {
      .callback = ws2812_encode, .arg = strip, .min_chunk_size = 8};
  *strip = (ws2812_t){.pin = pin};
  if (panio_esp32_rmt_tx_acquire(&channel, &strip->channel) != ESP_OK) {
    strip->channel = NULL;
    return false;
  }
  if (rmt_new_simple_encoder(&encoder, &strip->encoder) == ESP_OK) {
    if (rmt_enable(strip->channel) == ESP_OK) return true;
    rmt_del_encoder(strip->encoder);
  }
  rmt_del_channel(strip->channel);
  ws2812_hold_low(pin);
  strip->channel = NULL;
  return false;
}

static bool ws2812_send(ws2812_t *strip, const uint8_t *pixels, size_t len,
                        panio_neopixel_order_t order) {
  strip->order = order;
  rmt_transmit_config_t config = {.loop_count = 0};
  return rmt_transmit(strip->channel, strip->encoder, pixels, len, &config) == ESP_OK;
}

/* ---- On-board RGB LED: a WS2812 that acts as a plain or dimmable LED on its pin ---- */

#ifdef PANIO_ESP32_RGB_LED_PIN

#define RGB_LED_FULL 64 /* full brightness of the on-board LEDs is blinding */

static bool rgb_led_claimed;
static uint8_t rgb_led_level;

static bool rgb_led_active(uint8_t pin) {
  return pin == PANIO_ESP32_RGB_LED_PIN && rgb_led_claimed;
}

/* Blocks for the 330 us that one pixel and its latch take. */
static void rgb_led_set(uint8_t level) {
  uint8_t pixel[3] = {level, level, level};
  ws2812_t rgb_led;
  if (!ws2812_open(&rgb_led, PANIO_ESP32_RGB_LED_PIN)) return;
  if (ws2812_send(&rgb_led, pixel, sizeof pixel, PANIO_NEOPIXEL_GRB)) {
    rmt_tx_wait_all_done(rgb_led.channel, -1);
    rgb_led_level = level;
  }
  ws2812_close(&rgb_led);
}

static bool rgb_led_claim(uint8_t pin) {
  if (pin != PANIO_ESP32_RGB_LED_PIN) return false;
  rgb_led_claimed = true;
  rgb_led_set(0);
  return true;
}

static void rgb_led_release(uint8_t pin) {
  if (rgb_led_active(pin)) rgb_led_claimed = false;
}

#else

#define RGB_LED_FULL 1
static uint8_t rgb_led_level;
static bool rgb_led_active(uint8_t pin) { return (void)pin, false; }
static bool rgb_led_claim(uint8_t pin) { return (void)pin, false; }
static void rgb_led_set(uint8_t level) { (void)level; }
static void rgb_led_release(uint8_t pin) { (void)pin; }

#endif

/* ---- PWM: pins with the same frequency share a LEDC timer ---- */

static struct {
  uint32_t freq_hz;
  uint8_t bits;
} pwm_timers[LEDC_TIMER_MAX];
static uint8_t pwm_users[LEDC_TIMER_MAX];

static struct {
  bool active;
  uint8_t pin;
  uint8_t timer;
} pwm_channels[SOC_LEDC_CHANNEL_NUM];

/* Each entry is zero or an exclusively reserved channel plus one. */
static uint8_t reserved[LEDC_SPEED_MODE_MAX][LEDC_TIMER_MAX];
static _lock_t ledc_lock;

bool panio_esp32_ledc_reserve(ledc_mode_t mode, ledc_timer_t timer, ledc_channel_t ch) {
  if ((unsigned)mode >= LEDC_SPEED_MODE_MAX || (unsigned)timer >= LEDC_TIMER_MAX ||
      (unsigned)ch >= SOC_LEDC_CHANNEL_NUM) return false;
  _lock_acquire(&ledc_lock);
  bool free = !reserved[mode][timer];
  for (int i = 0; i < LEDC_TIMER_MAX; i++) {
    if (reserved[mode][i] == ch + 1) free = false;
  }
  if (mode == LEDC_LOW_SPEED_MODE && (pwm_channels[ch].active || pwm_users[timer]))
    free = false;
  if (free) reserved[mode][timer] = ch + 1;
  _lock_release(&ledc_lock);
  return free;
}

void panio_esp32_ledc_release(ledc_mode_t mode, ledc_timer_t timer, ledc_channel_t ch) {
  if ((unsigned)mode >= LEDC_SPEED_MODE_MAX || (unsigned)timer >= LEDC_TIMER_MAX) return;
  _lock_acquire(&ledc_lock);
  if (reserved[mode][timer] == ch + 1) reserved[mode][timer] = 0;
  _lock_release(&ledc_lock);
}

static int pwm_channel_of(uint8_t pin) {
  for (int i = 0; i < SOC_LEDC_CHANNEL_NUM; i++) {
    if (pwm_channels[i].active && pwm_channels[i].pin == pin) return i;
  }
  return -1;
}

static void pwm_release(uint8_t pin) {
  if (pwm_channel_of(pin) < 0) return;
  _lock_acquire(&ledc_lock);
  int channel = pwm_channel_of(pin);
  if (channel >= 0) {
    ledc_stop(LEDC_LOW_SPEED_MODE, (ledc_channel_t)channel, 0);
    pwm_users[pwm_channels[channel].timer]--;
    pwm_channels[channel].active = false;
  }
  _lock_release(&ledc_lock);
}

static int pwm_free_channel(void) {
  uint32_t taken = 0;
  for (int i = 0; i < LEDC_TIMER_MAX; i++) taken |= 1u << reserved[LEDC_LOW_SPEED_MODE][i];
  for (int i = 0; i < SOC_LEDC_CHANNEL_NUM; i++) {
    if (!pwm_channels[i].active && !(taken & (2u << i))) return i;
  }
  return -1;
}

static int pwm_timer_for(uint32_t freq_hz) {
  int unused = -1;
  for (int i = 0; i < LEDC_TIMER_MAX; i++) {
    if (reserved[LEDC_LOW_SPEED_MODE][i]) continue;
    if (pwm_users[i] > 0 && pwm_timers[i].freq_hz == freq_hz) return i;
    if (pwm_users[i] == 0) unused = i;
  }
  return unused;
}

static panio_err_t pwm_start_timer(int timer, uint32_t freq_hz) {
  if (pwm_users[timer] > 0) return PANIO_OK;
  uint32_t bits = ledc_find_suitable_duty_resolution(PWM_CLOCK_HZ, freq_hz);
  if (bits > PWM_MAX_BITS) bits = PWM_MAX_BITS;
  ledc_timer_config_t config = {
      .speed_mode = LEDC_LOW_SPEED_MODE,
      .duty_resolution = (ledc_timer_bit_t)bits,
      .timer_num = (ledc_timer_t)timer,
      .freq_hz = freq_hz,
      .clk_cfg = LEDC_AUTO_CLK,
  };
  if (bits == 0 || ledc_timer_config(&config) != ESP_OK) return PANIO_ERR_INVALID;
  pwm_timers[timer].freq_hz = freq_hz;
  pwm_timers[timer].bits = (uint8_t)bits;
  return PANIO_OK;
}

static panio_err_t pwm_claim(uint8_t pin, uint32_t freq_hz) {
  int channel = pwm_free_channel();
  int timer = pwm_timer_for(freq_hz);
  if (channel < 0 || timer < 0) return PANIO_ERR_BUSY;
  panio_err_t err = pwm_start_timer(timer, freq_hz);
  if (err != PANIO_OK) return err;
  ledc_channel_config_t config = {
      .gpio_num = pin,
      .speed_mode = LEDC_LOW_SPEED_MODE,
      .channel = (ledc_channel_t)channel,
      .timer_sel = (ledc_timer_t)timer,
  };
  if (ledc_channel_config(&config) != ESP_OK) return PANIO_ERR_INVALID;
  pwm_users[timer]++;
  pwm_channels[channel].active = true;
  pwm_channels[channel].pin = pin;
  pwm_channels[channel].timer = (uint8_t)timer;
  return PANIO_OK;
}

panio_err_t panio_hal_pwm_configure(uint8_t pin, uint32_t freq_hz) {
  if (!is_output(pin) || freq_hz == 0) return PANIO_ERR_INVALID;
  if (rgb_led_claim(pin)) return PANIO_OK;
  panio_hal_gpio_configure(pin, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  _lock_acquire(&ledc_lock);
  panio_err_t result = pwm_claim(pin, freq_hz);
  _lock_release(&ledc_lock);
  return result;
}

void panio_hal_pwm_set_duty_u16(uint8_t pin, uint16_t duty) {
  if (rgb_led_active(pin)) {
    rgb_led_set((uint8_t)((duty * RGB_LED_FULL + 65535u) >> 16));
    return;
  }
  int channel = pwm_channel_of(pin);
  if (channel < 0) return;
  uint32_t steps = 1u << pwm_timers[pwm_channels[channel].timer].bits;
  ledc_set_duty(LEDC_LOW_SPEED_MODE, (ledc_channel_t)channel, (duty * steps + 65535u) >> 16);
  ledc_update_duty(LEDC_LOW_SPEED_MODE, (ledc_channel_t)channel);
}

void panio_hal_pwm_stop(uint8_t pin) {
  if (rgb_led_active(pin)) rgb_led_set(0);
  else if (pwm_channel_of(pin) >= 0)
    panio_hal_gpio_configure(pin, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
}

/* ---- GPIO ---- */

static uint64_t output_levels;
static struct {
  uint8_t core : 1;
  uint8_t edge : 2;
} watches[GPIO_NUM_MAX];

static gpio_mode_t gpio_mode_of(panio_gpio_mode_t mode) {
  if (mode == PANIO_GPIO_OUTPUT) return GPIO_MODE_INPUT_OUTPUT;
  return mode == PANIO_GPIO_OPEN_DRAIN ? GPIO_MODE_INPUT_OUTPUT_OD : GPIO_MODE_INPUT;
}

static gpio_pull_mode_t gpio_pull_of(panio_gpio_pull_t pull) {
  if (pull == PANIO_GPIO_PULL_UP) return GPIO_PULLUP_ONLY;
  return pull == PANIO_GPIO_PULL_DOWN ? GPIO_PULLDOWN_ONLY : GPIO_FLOATING;
}

/* Takes the pin back from PWM, RMT and other peripherals. Outputs start low, open-drain pins start
 * released. Pads without an output driver have no pull resistors either. */
void panio_hal_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  if (mode == PANIO_GPIO_INPUT ? !is_gpio(pin) : !is_output(pin)) return;
  if (mode == PANIO_GPIO_OUTPUT && rgb_led_claim(pin)) return;
  rgb_led_release(pin);
  pwm_release(pin);
  gpio_num_t gpio = (gpio_num_t)pin;
  gpio_reset_pin(gpio);
  panio_hal_gpio_write(pin, mode == PANIO_GPIO_OPEN_DRAIN);
  if (is_output(pin)) gpio_set_pull_mode(gpio, gpio_pull_of(pull));
  gpio_set_direction(gpio, gpio_mode_of(mode));
  if (mode != PANIO_GPIO_INPUT)
    esp_rom_gpio_connect_out_signal(pin, SIG_GPIO_OUT_IDX, false, false);
}

bool panio_hal_gpio_read(uint8_t pin) {
  if (rgb_led_active(pin)) return rgb_led_level > 0;
  return pin < GPIO_NUM_MAX && GPIO_IS_VALID_GPIO(pin) && gpio_get_level((gpio_num_t)pin) != 0;
}

void panio_hal_gpio_write(uint8_t pin, bool level) {
  if (rgb_led_active(pin)) {
    rgb_led_set(level ? RGB_LED_FULL : 0);
    return;
  }
  if (!is_output(pin)) return;
  uint32_t irq = panio_hal_irq_save();
  uint64_t mask = UINT64_C(1) << pin;
  output_levels = level ? output_levels | mask : output_levels & ~mask;
  gpio_set_level((gpio_num_t)pin, level);
  panio_hal_irq_restore(irq);
}

void panio_hal_gpio_toggle(uint8_t pin) {
  if (rgb_led_active(pin)) panio_hal_gpio_write(pin, rgb_led_level == 0);
  else if (is_output(pin)) panio_hal_gpio_write(pin, !(output_levels >> pin & 1));
}

static bool edge_level(uint8_t pin) {
  if (watches[pin].edge == PANIO_GPIO_EDGE_BOTH) return gpio_get_level((gpio_num_t)pin) != 0;
  return watches[pin].edge == PANIO_GPIO_EDGE_RISE;
}

static void on_gpio_edge(void *context) {
  uint8_t pin = (uint8_t)(uintptr_t)context;
  panio_esp32_push(watches[pin].core, (panio_isr_event_t){.type = PANIO_EVENT_GPIO_EDGE,
                                                          .id = pin,
                                                          .arg0 = edge_level(pin),
                                                          .arg1 = (uint16_t)panio_hal_now_us()});
}

static gpio_int_type_t gpio_edge_of(panio_gpio_edge_t edge) {
  if (edge == PANIO_GPIO_EDGE_RISE) return GPIO_INTR_POSEDGE;
  return edge == PANIO_GPIO_EDGE_FALL ? GPIO_INTR_NEGEDGE : GPIO_INTR_ANYEDGE;
}

void panio_hal_gpio_watch_edge(uint8_t pin, panio_gpio_edge_t edge) {
  static bool service_installed;
  if (!is_gpio(pin)) return;
  if (!service_installed) service_installed = gpio_install_isr_service(0) == ESP_OK;
  gpio_num_t gpio = (gpio_num_t)pin;
  gpio_isr_handler_remove(gpio);
  if (edge == PANIO_GPIO_EDGE_NONE) return;
  watches[pin].core = panio_hal_core_id();
  watches[pin].edge = (uint8_t)edge;
  gpio_set_intr_type(gpio, gpio_edge_of(edge));
  gpio_isr_handler_add(gpio, on_gpio_edge, (void *)(uintptr_t)pin);
}

/* ---- NeoPixel ---- */

static operation_t strip_op;
static ws2812_t strip;
static TaskHandle_t strip_worker;

/* Deleting a channel requires task context. Release it before waking the writer. */
static void finish_strip(void *context) {
  (void)context;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    esp_err_t result = rmt_tx_wait_all_done(strip.channel, -1);
    ws2812_close(&strip);
    complete(&strip_op, result == ESP_OK ? PANIO_OK : PANIO_ERR_BUS);
  }
}

panio_err_t panio_hal_neopixel_write_async(uint8_t pin, const uint8_t *buf, uint16_t len,
                                           panio_neopixel_order_t order, uint8_t task_id) {
  if (!is_output(pin) || order > PANIO_NEOPIXEL_RGBW) return PANIO_ERR_INVALID;
  if (len == 0 || len % ws2812_stride(order) != 0) return PANIO_ERR_INVALID;
  if (strip_op.owner != 0) return PANIO_ERR_BUSY;
  rgb_led_release(pin);
  pwm_release(pin);
  if (!start_worker(&strip_worker, finish_strip, NULL)) return PANIO_ERR_BUS;
  if (!ws2812_open(&strip, pin)) return PANIO_ERR_BUSY;
  begin(&strip_op, task_id, NULL);
  if (ws2812_send(&strip, buf, len, order)) {
    xTaskNotifyGive(strip_worker);
    return PANIO_OK;
  }
  ws2812_close(&strip);
  strip_op.owner = 0;
  return PANIO_ERR_BUS;
}

/* ---- ADC: a one-shot conversion takes some 30 us, less than handing it to another task ---- */

panio_err_t panio_hal_adc_read_async(uint8_t pin, uint8_t task_id, uint16_t *out_value) {
  static adc_oneshot_unit_handle_t units[SOC_ADC_PERIPH_NUM];
  adc_unit_t unit;
  adc_channel_t channel;
  if (!is_gpio(pin) || adc_oneshot_io_to_channel(pin, &unit, &channel) != ESP_OK)
    return PANIO_ERR_INVALID;
  if (units[unit] == NULL) {
    adc_oneshot_unit_init_cfg_t config = {.unit_id = unit};
    if (adc_oneshot_new_unit(&config, &units[unit]) != ESP_OK) return PANIO_ERR_INVALID;
  }
  adc_oneshot_chan_cfg_t config = {.atten = ADC_ATTEN_DB_12, .bitwidth = ADC_BITWIDTH_12};
  if (adc_oneshot_config_channel(units[unit], channel, &config) != ESP_OK) return PANIO_ERR_INVALID;
  int raw;
  if (adc_oneshot_read(units[unit], channel, &raw) != ESP_OK) return PANIO_ERR_BUSY;
  *out_value = (uint16_t)(raw << 4 | raw >> 8);
  panio_esp32_push(panio_hal_core_id(),
                   (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
  return PANIO_OK;
}

/* ---- I2C ---- */

typedef struct {
  operation_t op;
  TaskHandle_t worker;
  i2c_master_bus_handle_t bus; /* NULL = not configured */
  i2c_master_dev_handle_t device;
  uint32_t freq_hz;
  uint8_t addr;
  uint8_t device_addr;
  const uint8_t *tx;
  uint8_t *rx;
  uint16_t tx_len;
  uint16_t rx_len;
} i2c_bus_t;

static i2c_bus_t i2c_buses[I2C_BUSES];

#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
#define SCCB_I2C_PORT 1 /* CONFIG_SCCB_HARDWARE_I2C_PORT1 */
static _lock_t sccb_lock;
static bool sccb_reserved;

bool panio_esp32_sccb_claim(void) {
  _lock_acquire(&sccb_lock);
  bool available = !sccb_reserved && i2c_buses[SCCB_I2C_PORT].bus == NULL;
  if (available) sccb_reserved = true;
  _lock_release(&sccb_lock);
  return available;
}

void panio_esp32_sccb_release(void) {
  _lock_acquire(&sccb_lock);
  sccb_reserved = false;
  _lock_release(&sccb_lock);
}
#endif

static panio_err_t i2c_error(esp_err_t err) {
  switch (err) {
    case ESP_OK:
      return PANIO_OK;
    case ESP_ERR_TIMEOUT:
      return PANIO_ERR_TIMEOUT;
    case ESP_ERR_INVALID_STATE: /* IDF 5.5 reports a missing acknowledge as either of these */
    case ESP_ERR_INVALID_RESPONSE:
      return PANIO_ERR_NACK;
    default:
      return PANIO_ERR_BUS;
  }
}

static esp_err_t i2c_transfer(i2c_bus_t *bus) {
  int timeout_ms = (int)((bus->tx_len + bus->rx_len + 2) * UINT64_C(18000) / bus->freq_hz) +
                   I2C_TIMEOUT_MARGIN_MS;
  if (bus->device_addr != bus->addr) {
    esp_err_t err = i2c_master_device_change_address(bus->device, bus->addr, timeout_ms);
    if (err != ESP_OK) return err;
    bus->device_addr = bus->addr;
  }
  if (bus->rx_len == 0) return i2c_master_transmit(bus->device, bus->tx, bus->tx_len, timeout_ms);
  if (bus->tx_len == 0) return i2c_master_receive(bus->device, bus->rx, bus->rx_len, timeout_ms);
  return i2c_master_transmit_receive(bus->device, bus->tx, bus->tx_len, bus->rx, bus->rx_len,
                                     timeout_ms);
}

static void i2c_worker(void *context) {
  i2c_bus_t *bus = context;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    panio_err_t err = i2c_error(i2c_transfer(bus));
    if (err == PANIO_ERR_TIMEOUT || err == PANIO_ERR_BUS) i2c_master_bus_reset(bus->bus);
    complete(&bus->op, err);
  }
}

static void i2c_close(i2c_bus_t *bus) {
  if (bus->bus == NULL) return;
  i2c_master_bus_rm_device(bus->device);
  i2c_del_master_bus(bus->bus);
  bus->bus = NULL;
}

static bool i2c_open(i2c_bus_t *bus, uint8_t port, uint8_t sda, uint8_t scl) {
  i2c_master_bus_config_t bus_config = {
      .i2c_port = port,
      .sda_io_num = (gpio_num_t)sda,
      .scl_io_num = (gpio_num_t)scl,
      .clk_source = I2C_CLK_SRC_DEFAULT,
      .glitch_ignore_cnt = 7,
      .flags.enable_internal_pullup = true,
  };
  i2c_device_config_t device_config = {.dev_addr_length = I2C_ADDR_BIT_LEN_7,
                                       .scl_speed_hz = bus->freq_hz};
  if (i2c_new_master_bus(&bus_config, &bus->bus) != ESP_OK) {
    bus->bus = NULL;
    return false;
  }
  bus->device_addr = 0;
  if (i2c_master_bus_add_device(bus->bus, &device_config, &bus->device) == ESP_OK) return true;
  i2c_del_master_bus(bus->bus);
  bus->bus = NULL;
  return false;
}

static panio_err_t configure_i2c(uint8_t bus, uint8_t sda, uint8_t scl, uint32_t freq_hz) {
  i2c_bus_t *state = &i2c_buses[bus];
  if (state->op.owner != 0) return PANIO_ERR_BUSY;
  /* A missing acknowledge is a result here, not something to print. */
  esp_log_level_set("i2c.master", ESP_LOG_NONE);
  i2c_close(state);
  panio_hal_gpio_configure(sda, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  panio_hal_gpio_configure(scl, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  state->freq_hz = freq_hz < I2C_MAX_HZ ? freq_hz : I2C_MAX_HZ;
  if (!i2c_open(state, bus, sda, scl)) return PANIO_ERR_INVALID;
  return start_worker(&state->worker, i2c_worker, state) ? PANIO_OK : PANIO_ERR_BUS;
}

panio_err_t panio_hal_i2c_configure(uint8_t bus, uint8_t sda, uint8_t scl, uint32_t freq_hz) {
  if (bus >= I2C_BUSES || sda == scl || freq_hz < MIN_BUS_HZ) return PANIO_ERR_INVALID;
  if (!is_output(sda) || !is_output(scl)) return PANIO_ERR_INVALID;
#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
  if (bus == SCCB_I2C_PORT) {
    _lock_acquire(&sccb_lock);
    panio_err_t err = sccb_reserved ? PANIO_ERR_BUSY : configure_i2c(bus, sda, scl, freq_hz);
    _lock_release(&sccb_lock);
    return err;
  }
#endif
  return configure_i2c(bus, sda, scl, freq_hz);
}

panio_err_t panio_hal_i2c_write_read_async(uint8_t bus, uint8_t addr, const uint8_t *tx,
                                           uint16_t tx_len, uint8_t *rx, uint16_t rx_len,
                                           uint8_t task_id, panio_err_t *out_err) {
  if (bus >= I2C_BUSES || addr > 0x7F || tx_len + rx_len == 0) return PANIO_ERR_INVALID;
  i2c_bus_t *state = &i2c_buses[bus];
  if (state->bus == NULL) return PANIO_ERR_INVALID;
  if (state->op.owner != 0) return PANIO_ERR_BUSY;
  state->addr = addr;
  state->tx = tx;
  state->tx_len = tx_len;
  state->rx = rx;
  state->rx_len = rx_len;
  begin(&state->op, task_id, out_err);
  xTaskNotifyGive(state->worker);
  return PANIO_OK;
}

panio_err_t panio_hal_i2c_write_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t tx_len,
                                      uint8_t task_id, panio_err_t *out_err) {
  return panio_hal_i2c_write_read_async(bus, addr, tx, tx_len, NULL, 0, task_id, out_err);
}

panio_err_t panio_hal_i2c_read_async(uint8_t bus, uint8_t addr, uint8_t *rx, uint16_t rx_len,
                                     uint8_t task_id, panio_err_t *out_err) {
  return panio_hal_i2c_write_read_async(bus, addr, NULL, 0, rx, rx_len, task_id, out_err);
}

/* ---- SPI ---- */

typedef struct {
  operation_t op;
  TaskHandle_t worker;
  spi_device_handle_t device; /* NULL = not configured */
  const uint8_t *tx;
  uint8_t *rx;
  size_t len;
} spi_bus_t;

static spi_bus_t spi_buses[SPI_BUSES];

#if CONFIG_IDF_TARGET_ESP32

/* Bus 0 is VSPI: boards expose its direct pins, and PSRAM takes HSPI. */
spi_host_device_t panio_esp32_spi_host_of(uint8_t bus) { return (spi_host_device_t)(SPI3_HOST - bus); }

/* Through the GPIO matrix, MISO arrives too late for the driver to accept faster clocks. */
static int spi_max_hz(spi_host_device_t host, uint8_t mosi, uint8_t miso, uint8_t sck) {
  const spi_signal_conn_t *direct = &spi_periph_signal[host];
  bool is_direct = mosi == direct->spid_iomux_pin && miso == direct->spiq_iomux_pin &&
                   sck == direct->spiclk_iomux_pin;
  return miso == PANIO_PIN_NONE || is_direct ? SPI_MAX_HZ : spi_get_freq_limit(true, 0);
}

#else

spi_host_device_t panio_esp32_spi_host_of(uint8_t bus) { return (spi_host_device_t)(SPI2_HOST + bus); }

static int spi_max_hz(spi_host_device_t host, uint8_t mosi, uint8_t miso, uint8_t sck) {
  (void)host, (void)mosi, (void)miso, (void)sck;
  return SPI_MAX_HZ;
}

#endif

/* CS stays low from the first chunk to the last. */
static esp_err_t spi_transfer(const spi_bus_t *bus) {
  esp_err_t err = ESP_OK;
  spi_device_acquire_bus(bus->device, portMAX_DELAY);
  for (size_t offset = 0; offset < bus->len && err == ESP_OK; offset += SPI_CHUNK) {
    size_t left = bus->len - offset;
    spi_transaction_t chunk = {
        .flags = left > SPI_CHUNK ? SPI_TRANS_CS_KEEP_ACTIVE : 0,
        .length = 8 * (left > SPI_CHUNK ? SPI_CHUNK : left),
        .tx_buffer = bus->tx + offset,
        .rx_buffer = bus->rx != NULL ? bus->rx + offset : NULL,
    };
    err = spi_device_transmit(bus->device, &chunk);
  }
  spi_device_release_bus(bus->device);
  return err;
}

static void spi_worker(void *context) {
  spi_bus_t *bus = context;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    complete(&bus->op, spi_transfer(bus) == ESP_OK ? PANIO_OK : PANIO_ERR_BUS);
  }
}

static int optional_pin(uint8_t pin) { return pin == PANIO_PIN_NONE ? -1 : pin; }

static bool spi_pins_ok(uint8_t mosi, uint8_t miso, uint8_t sck, uint8_t cs) {
  if (!is_output(mosi) || !is_output(sck)) return false;
  if (miso != PANIO_PIN_NONE && !is_gpio(miso)) return false;
  return cs == PANIO_PIN_NONE || is_output(cs);
}

typedef struct {
  uint8_t mosi, miso, sck;
  unsigned users;
} spi_host_t;

static spi_host_t spi_hosts[SPI_BUSES];
static _lock_t spi_lock;

static esp_err_t spi_open_host(spi_host_device_t host, uint8_t mosi, uint8_t miso, uint8_t sck) {
  uint8_t pins[] = {mosi, miso, sck};
  for (size_t i = 0; i < sizeof pins; i++) {
    panio_hal_gpio_configure(pins[i], PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  }
  spi_bus_config_t bus_config = {
      .mosi_io_num = mosi,
      .miso_io_num = optional_pin(miso),
      .sclk_io_num = sck,
      .quadwp_io_num = -1,
      .quadhd_io_num = -1,
      .max_transfer_sz = SPI_CHUNK,
      /* A MISO that joins later uses the GPIO matrix, whose timing the driver selects per bus. */
      .flags = miso == PANIO_PIN_NONE ? SPICOMMON_BUSFLAG_GPIO_PINS : 0,
  };
  return spi_bus_initialize(host, &bus_config, SPI_DMA_CH_AUTO);
}

esp_err_t panio_esp32_spi_host_acquire(spi_host_device_t host, uint8_t mosi, uint8_t miso,
                                       uint8_t sck) {
  if (host < SPI2_HOST || host >= SOC_SPI_PERIPH_NUM ||
      !spi_pins_ok(mosi, miso, sck, PANIO_PIN_NONE)) return ESP_ERR_INVALID_ARG;
  _lock_acquire(&spi_lock);
  spi_host_t *state = &spi_hosts[host - SPI2_HOST];
  esp_err_t result = ESP_OK;
  if (!state->users) {
    result = spi_open_host(host, mosi, miso, sck);
    if (result == ESP_OK) *state = (spi_host_t){mosi, miso, sck, 1};
  } else if (mosi != state->mosi || sck != state->sck ||
             (miso != PANIO_PIN_NONE && state->miso != PANIO_PIN_NONE && miso != state->miso)) {
    result = ESP_ERR_INVALID_STATE;
  } else {
    /* A write-only display may have opened the bus before the SD reader. */
    if (state->miso == PANIO_PIN_NONE && miso != PANIO_PIN_NONE) {
      panio_hal_gpio_configure(miso, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
      esp_rom_gpio_connect_in_signal(miso, spi_periph_signal[host].spiq_in, false);
      state->miso = miso;
    }
    state->users++;
  }
  _lock_release(&spi_lock);
  return result;
}

void panio_esp32_spi_host_release(spi_host_device_t host) {
  if (host < SPI2_HOST || host >= SOC_SPI_PERIPH_NUM) return;
  _lock_acquire(&spi_lock);
  spi_host_t *state = &spi_hosts[host - SPI2_HOST];
  if (state->users && --state->users == 0) {
    ESP_ERROR_CHECK(spi_bus_free(host));
    /* The driver does not know a MISO that joined later. */
    esp_rom_gpio_connect_in_signal(GPIO_MATRIX_CONST_ZERO_INPUT, spi_periph_signal[host].spiq_in,
                                   false);
    state->miso = PANIO_PIN_NONE;
  }
  _lock_release(&spi_lock);
}

static void spi_close(spi_host_device_t host, spi_bus_t *bus) {
  if (bus->device == NULL) return;
  spi_bus_remove_device(bus->device);
  panio_esp32_spi_host_release(host);
  bus->device = NULL;
}

/* The clock is the fastest supported one that does not exceed freq_hz. */
panio_err_t panio_hal_spi_configure(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck,
                                    uint8_t cs, uint32_t freq_hz, uint8_t mode) {
  if (bus >= SPI_BUSES || mode > 3 || freq_hz < MIN_BUS_HZ) return PANIO_ERR_INVALID;
  if (!spi_pins_ok(mosi, miso, sck, cs)) return PANIO_ERR_INVALID;
  spi_bus_t *state = &spi_buses[bus];
  if (state->op.owner != 0) return PANIO_ERR_BUSY;
  spi_host_device_t host = panio_esp32_spi_host_of(bus);
  int max_hz = spi_max_hz(host, mosi, miso, sck);
  spi_close(host, state);
  if (panio_esp32_spi_host_acquire(host, mosi, miso, sck) != ESP_OK) return PANIO_ERR_INVALID;
  panio_hal_gpio_configure(cs, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  spi_device_interface_config_t device_config = {
      .mode = mode,
      .clock_speed_hz = freq_hz < (uint32_t)max_hz ? (int)freq_hz : max_hz,
      .spics_io_num = optional_pin(cs),
      /* Without MISO there is no input timing that limits the clock. */
      .flags = miso == PANIO_PIN_NONE ? SPI_DEVICE_NO_DUMMY : 0,
      .queue_size = 1,
  };
  if (spi_bus_add_device(host, &device_config, &state->device) != ESP_OK) {
    state->device = NULL;
    panio_esp32_spi_host_release(host);
    return PANIO_ERR_INVALID;
  }
  if (start_worker(&state->worker, spi_worker, state)) return PANIO_OK;
  spi_close(host, state);
  return PANIO_ERR_BUS;
}

panio_err_t panio_hal_spi_transfer_async(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                         uint8_t task_id, panio_err_t *out_err) {
  if (bus >= SPI_BUSES || spi_buses[bus].device == NULL || len == 0) return PANIO_ERR_INVALID;
  spi_bus_t *state = &spi_buses[bus];
  if (state->op.owner != 0) return PANIO_ERR_BUSY;
  state->tx = tx;
  state->rx = rx;
  state->len = len;
  begin(&state->op, task_id, out_err);
  xTaskNotifyGive(state->worker);
  return PANIO_OK;
}

panio_err_t panio_hal_spi_write_async(uint8_t bus, const uint8_t *tx, size_t len, uint8_t task_id,
                                      panio_err_t *out_err) {
  return panio_hal_spi_transfer_async(bus, tx, NULL, len, task_id, out_err);
}

/* ---- UART ---- */

typedef struct {
  uart_port_t port;
  QueueHandle_t events; /* NULL = not configured */
  operation_t tx_op;
  TaskHandle_t tx_worker;
  const uint8_t *tx;
  uint16_t tx_len;
  operation_t rx_op;
  TaskHandle_t rx_worker;
  uint8_t *rx;
  uint16_t rx_cap;
  uint16_t *rx_len;
} uart_bus_t;

static uart_bus_t uart_buses[UART_BUSES];

static void uart_tx_worker(void *context) {
  uart_bus_t *bus = context;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    int sent = uart_write_bytes(bus->port, bus->tx, bus->tx_len);
    complete(&bus->tx_op, sent == bus->tx_len ? PANIO_OK : PANIO_ERR_BUS);
  }
}

static panio_err_t uart_event_error(uart_event_type_t type) {
  if (type == UART_FRAME_ERR || type == UART_PARITY_ERR) return PANIO_ERR_FRAMING;
  return type == UART_FIFO_OVF || type == UART_BUFFER_FULL ? PANIO_ERR_OVERRUN : PANIO_OK;
}

/* Returns once at least one byte is buffered or the line reported an error. */
static panio_err_t uart_wait_readable(const uart_bus_t *bus, size_t *available) {
  for (;;) {
    uart_event_t event;
    panio_err_t err = PANIO_OK;
    while (err == PANIO_OK && xQueueReceive(bus->events, &event, 0))
      err = uart_event_error(event.type);
    uart_get_buffered_data_len(bus->port, available);
    if (err != PANIO_OK || *available > 0) return err;
    xQueuePeek(bus->events, &event, portMAX_DELAY);
  }
}

static void uart_rx_worker(void *context) {
  uart_bus_t *bus = context;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    size_t available = 0;
    panio_err_t err = uart_wait_readable(bus, &available);
    uint32_t wanted = available < bus->rx_cap ? available : bus->rx_cap;
    int len = wanted > 0 ? uart_read_bytes(bus->port, bus->rx, wanted, 0) : 0;
    *bus->rx_len = (uint16_t)(len > 0 ? len : 0);
    complete(&bus->rx_op, err);
  }
}

static bool uart_open(uart_bus_t *bus, uint8_t tx, uint8_t rx, uint32_t baud) {
  uart_config_t config = {
      .baud_rate = (int)baud,
      .data_bits = UART_DATA_8_BITS,
      .parity = UART_PARITY_DISABLE,
      .stop_bits = UART_STOP_BITS_1,
      .flow_ctrl = UART_HW_FLOWCTRL_DISABLE,
      .source_clk = UART_SCLK_DEFAULT,
  };
  if (bus->events == NULL &&
      uart_driver_install(bus->port, UART_RX_BUFFER, 0, UART_EVENTS, &bus->events, 0) != ESP_OK) {
    return false;
  }
  if (uart_param_config(bus->port, &config) != ESP_OK) return false;
  return uart_set_pin(bus->port, tx, rx, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE) == ESP_OK;
}

panio_err_t panio_hal_uart_configure(uint8_t bus, uint8_t tx, uint8_t rx, uint32_t baud) {
  if (bus >= UART_BUSES || tx == rx || baud == 0) return PANIO_ERR_INVALID;
  if (!is_output(tx) || !is_gpio(rx)) return PANIO_ERR_INVALID;
  uart_bus_t *state = &uart_buses[bus];
  if (state->tx_op.owner != 0 || state->rx_op.owner != 0) return PANIO_ERR_BUSY;
  panio_hal_gpio_configure(tx, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  panio_hal_gpio_configure(rx, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  state->port = (uart_port_t)bus;
  if (!uart_open(state, tx, rx, baud)) return PANIO_ERR_INVALID;
  bool started = start_worker(&state->tx_worker, uart_tx_worker, state) &&
                 start_worker(&state->rx_worker, uart_rx_worker, state);
  return started ? PANIO_OK : PANIO_ERR_BUS;
}

panio_err_t panio_hal_uart_write_async(uint8_t bus, const uint8_t *tx, uint16_t tx_len,
                                       uint8_t task_id, panio_err_t *out_err) {
  if (bus >= UART_BUSES || uart_buses[bus].tx_worker == NULL || tx_len == 0)
    return PANIO_ERR_INVALID;
  uart_bus_t *state = &uart_buses[bus];
  if (state->tx_op.owner != 0) return PANIO_ERR_BUSY;
  state->tx = tx;
  state->tx_len = tx_len;
  begin(&state->tx_op, task_id, out_err);
  xTaskNotifyGive(state->tx_worker);
  return PANIO_OK;
}

panio_err_t panio_hal_uart_read_async(uint8_t bus, uint8_t *rx, uint16_t cap, uint16_t *out_len,
                                      uint8_t task_id, panio_err_t *out_err) {
  if (bus >= UART_BUSES || uart_buses[bus].rx_worker == NULL || cap == 0) return PANIO_ERR_INVALID;
  uart_bus_t *state = &uart_buses[bus];
  if (state->rx_op.owner != 0) return PANIO_ERR_BUSY;
  state->rx = rx;
  state->rx_cap = cap;
  state->rx_len = out_len;
  begin(&state->rx_op, task_id, out_err);
  xTaskNotifyGive(state->rx_worker);
  return PANIO_OK;
}

/* One line per message, on UART0 and, on boards that have it, USB-Serial-JTAG. */
void panio_hal_uart_log(const char *msg) {
  puts(msg);
  fflush(stdout);
}

/* ---- Services shared by the radios ---- */

#if (defined(PANIO_USE_WIFI) && PANIO_USE_WIFI) || (defined(PANIO_USE_BLE) && PANIO_USE_BLE)

esp_err_t panio_esp32_nvs_init(void) {
  esp_err_t err = nvs_flash_init();
  if (err != ESP_ERR_NVS_NO_FREE_PAGES && err != ESP_ERR_NVS_NEW_VERSION_FOUND) return err;
  err = nvs_flash_erase();
  return err == ESP_OK ? nvs_flash_init() : err;
}

esp_err_t panio_esp32_event_loop_init(void) {
  esp_err_t err = esp_event_loop_create_default();
  return err == ESP_ERR_INVALID_STATE ? ESP_OK : err;
}

#endif

/* ---- Lifecycle & dual-core ---- */

#ifdef PANIO_ESP32_POWER_HOLD_PIN

/* The pin latches the battery supply. Its level is set before its driver turns on, so that it never
 * pulls the latch low. */
static void hold_power(void) {
  gpio_set_level(PANIO_ESP32_POWER_HOLD_PIN, 1);
  gpio_config_t config = {
      .pin_bit_mask = UINT64_C(1) << PANIO_ESP32_POWER_HOLD_PIN,
      .mode = GPIO_MODE_INPUT_OUTPUT,
  };
  gpio_config(&config);
  gpio_hold_dis(PANIO_ESP32_POWER_HOLD_PIN);
}

/* Deep sleep turns the output driver off, so the pad itself keeps the level until the next boot. */
static void latch_power(void) { gpio_hold_en(PANIO_ESP32_POWER_HOLD_PIN); }

#else

static void hold_power(void) {}
static void latch_power(void) {}

#endif

void panio_hal_init(void) {
  hold_power();
#if defined(PANIO_USE_PSRAM) && PANIO_USE_PSRAM
  panio_esp32_psram_link();
#endif
  esp_log_level_set("gpio", ESP_LOG_NONE);
  executors[0] = xTaskGetCurrentTaskHandle();
}

/* fsync waits for UART0 and USB-Serial-JTAG alike and needs no installed driver. */
static void flush_console(void) {
  fflush(stdout);
  fsync(fileno(stdout));
  esp_rom_output_tx_wait_idle(0);
}

_Noreturn void panio_hal_reset(void) {
  flush_console();
  esp_restart();
}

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
  if (!is_gpio(pin) || !esp_sleep_is_valid_wakeup_gpio(gpio)) return ESP_ERR_INVALID_ARG;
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

_Noreturn void panio_hal_deep_sleep(const panio_sleep_cfg_t *cfg) {
  for (uint8_t bus = 0; bus < UART_BUSES; bus++) {
    if (!uart_buses[bus].events) continue;
    while (uart_buses[bus].tx_op.owner) vTaskDelay(1);
    uart_wait_tx_done(uart_buses[bus].port, portMAX_DELAY);
  }
#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
  stop_ble();
#endif
#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
  esp_wifi_stop();
#endif
  flush_console();
  if (cfg->timer_ms)
    ESP_ERROR_CHECK(esp_sleep_enable_timer_wakeup((uint64_t)cfg->timer_ms * 1000ULL));
  if (cfg->wake_pin != PANIO_PIN_NONE)
    ESP_ERROR_CHECK(arm_wake_pin(cfg->wake_pin, cfg->wake_level));
  latch_power();
  esp_deep_sleep_start();
}

/* Weak, so that an application may define app_main itself. */
extern int main(void) __attribute__((weak));
void __attribute__((weak)) app_main(void) { main(); }

#if PANIO_CORES > 1

static void core1_task(void *entry) {
  executors[1] = xTaskGetCurrentTaskHandle();
  ((void (*)(void))entry)();
  vTaskDelete(NULL);
}

void panio_hal_core1_launch(void (*entry)(void)) {
  BaseType_t created =
      xTaskCreatePinnedToCore(core1_task, "panio1", CORE1_STACK, (void *)entry, 1, NULL, 1);
  configASSERT(created == pdPASS);
}

void panio_hal_core_notify(uint8_t target_core) { notify(target_core); }

#endif
