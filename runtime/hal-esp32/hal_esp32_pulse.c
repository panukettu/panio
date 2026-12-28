#if defined(PANIO_USE_PULSE) && PANIO_USE_PULSE

#include "hal_esp32_internal.h"
#include "panio_pulse_proto.h"
#include "driver/gpio.h"
#include "driver/rmt_rx.h"
#include "driver/rmt_tx.h"
#include "esp_rom_gpio.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "hal/gpio_ll.h"
#include "soc/gpio_sig_map.h"
#include "soc/soc_caps.h"

enum { START = 1, RECEIVED = 2, TIMEOUT = 4 };

typedef struct {
  uint8_t pin, task;
  uint32_t hz, carrier, timeout_ms;
  bool idle;
  const panio_pulse_t *tx;
  uint16_t length, idle_ticks, cap;
  panio_pulse_t *rx;
  uint16_t *count;
  panio_err_t *error;
} request_t;

typedef struct {
  TaskHandle_t worker;
  esp_timer_handle_t timer;
  request_t job;
  volatile bool busy;
  rmt_channel_handle_t tx, rx;
  rmt_encoder_handle_t encoder;
  rmt_receive_config_t capture;
  rmt_symbol_word_t symbols[SOC_RMT_MEM_WORDS_PER_CHANNEL];
  volatile esp_err_t armed;
  uint16_t skip, used;
  bool overrun;
} pulse_t;

static pulse_t ports[PANIO_CORES];

static size_t encode(const void *data, size_t bytes, size_t written, size_t available,
                     rmt_symbol_word_t *symbols, bool *done, void *ctx) {
  const panio_pulse_t *words = data;
  size_t count = bytes / sizeof(*words), index = 2 * written, n = 0;
  while (index < count && n < available) {
    panio_pulse_t a = words[index++];
    panio_pulse_t b = index < count ? words[index++] : 0;
    symbols[n++] = (rmt_symbol_word_t){
        .duration0 = PANIO_PULSE_TICKS(a), .level0 = PANIO_PULSE_LEVEL(a),
        .duration1 = PANIO_PULSE_TICKS(b), .level1 = PANIO_PULSE_LEVEL(b)};
  }
  *done = index == count;
  (void)ctx;
  return n;
}

static esp_err_t arm(pulse_t *p) {
  return rmt_receive(p->rx, p->symbols, sizeof p->symbols, &p->capture);
}

static bool sent(rmt_channel_handle_t ch, const rmt_tx_done_event_data_t *event, void *ctx) {
  pulse_t *p = ctx;
  (void)ch;
  (void)event;
  gpio_ll_output_disable(&GPIO, p->job.pin);
  if (!p->skip) p->armed = arm(p);
  return false;
}

static void append(pulse_t *p, bool level, uint16_t ticks) {
  if (p->overrun) return;
  if (!p->used && level == p->job.idle) return;
  if (!p->used && p->skip) {
    ticks = ticks > p->skip ? ticks - p->skip : 0;
  }
  if (p->used == p->job.cap) p->overrun = true;
  else p->job.rx[p->used++] = PANIO_PULSE(level, ticks);
}

static bool received(rmt_channel_handle_t ch, const rmt_rx_done_event_data_t *event, void *ctx) {
  pulse_t *p = ctx;
  (void)ch;
  for (size_t i = 0; i < event->num_symbols; i++) {
    rmt_symbol_word_t word = event->received_symbols[i];
    if (!word.duration0) break;
    append(p, word.level0, word.duration0);
    if (!word.duration1) break;
    append(p, word.level1, word.duration1);
  }
#if SOC_RMT_SUPPORT_RX_PINGPONG
  if (!event->flags.is_last) return false;
#else
  if (event->num_symbols == SOC_RMT_MEM_WORDS_PER_CHANNEL) {
    rmt_symbol_word_t last = event->received_symbols[event->num_symbols - 1];
    if (last.duration0 && last.duration1) p->overrun = true;
  }
#endif
  BaseType_t wake = pdFALSE;
  xTaskNotifyFromISR(p->worker, RECEIVED, eSetBits, &wake);
  return wake == pdTRUE;
}

static esp_err_t setup_rx(pulse_t *p) {
  const request_t *r = &p->job;
  if (!r->tx) {
    esp_err_t status = gpio_set_direction(r->pin, GPIO_MODE_INPUT);
    if (status != ESP_OK) return status;
  }
  rmt_rx_channel_config_t cfg = {
      .gpio_num = r->pin, .clk_src = RMT_CLK_SRC_DEFAULT, .resolution_hz = r->hz,
      .mem_block_symbols = SOC_RMT_MEM_WORDS_PER_CHANNEL,
  };
  p->capture = (rmt_receive_config_t){
      .signal_range_max_ns = ((uint64_t)r->idle_ticks * 1000000000u + r->hz - 1) / r->hz,
#if SOC_RMT_SUPPORT_RX_PINGPONG
      .flags.en_partial_rx = true,
#endif
  };
  esp_err_t status = rmt_new_rx_channel(&cfg, &p->rx);
  if (status != ESP_OK) return status;
  rmt_rx_event_callbacks_t callbacks = {.on_recv_done = received};
  status = rmt_rx_register_event_callbacks(p->rx, &callbacks, p);
  if (status == ESP_OK) status = rmt_enable(p->rx);
  if (status != ESP_OK) {
    rmt_del_channel(p->rx);
    p->rx = NULL;
  }
  return status;
}

static esp_err_t setup_tx(pulse_t *p) {
  const request_t *r = &p->job;
  rmt_tx_channel_config_t cfg = {
      .gpio_num = r->pin, .clk_src = RMT_CLK_SRC_DEFAULT, .resolution_hz = r->hz,
      .mem_block_symbols = SOC_RMT_MEM_WORDS_PER_CHANNEL, .trans_queue_depth = 1,
      .flags = {.init_level = r->idle, .io_loop_back = r->rx != NULL,
                .io_od_mode = r->rx && r->idle && r->length == 1},
  };
  esp_err_t status = panio_esp32_rmt_tx_acquire(&cfg, &p->tx);
  if (status != ESP_OK) return status;
  rmt_simple_encoder_config_t encoder = {.callback = encode, .min_chunk_size = 1};
  status = rmt_new_simple_encoder(&encoder, &p->encoder);
  if (status == ESP_OK && r->carrier) {
    rmt_carrier_config_t carrier = {.frequency_hz = r->carrier, .duty_cycle = 0.33f};
    status = rmt_apply_carrier(p->tx, &carrier);
  }
  if (status == ESP_OK && r->rx) {
    rmt_tx_event_callbacks_t callbacks = {.on_trans_done = sent};
    status = rmt_tx_register_event_callbacks(p->tx, &callbacks, p);
  }
  if (status == ESP_OK) status = rmt_enable(p->tx);
  if (status != ESP_OK) {
    rmt_del_channel(p->tx);
    p->tx = NULL;
  }
  return status;
}

static void release(pulse_t *p) {
  if (p->rx) {
    rmt_disable(p->rx);
    rmt_del_channel(p->rx);
    p->rx = NULL;
  }
  if (p->tx) {
    panio_esp32_rmt_tx_release(p->tx);
    p->tx = NULL;
    if (!p->job.rx) {
      gpio_set_level(p->job.pin, p->job.idle);
      esp_rom_gpio_connect_out_signal(p->job.pin, SIG_GPIO_OUT_IDX, false, false);
      gpio_set_direction(p->job.pin, GPIO_MODE_OUTPUT);
    }
  }
  if (p->encoder) {
    rmt_del_encoder(p->encoder);
    p->encoder = NULL;
  }
}

static void expired(void *ctx) {
  pulse_t *p = ctx;
  xTaskNotify(p->worker, TIMEOUT, eSetBits);
}

static panio_err_t await_capture(pulse_t *p) {
  uint64_t timeout = (uint64_t)p->job.timeout_ms * 1000;
  int64_t deadline = esp_timer_get_time() + timeout;
  if (esp_timer_start_once(p->timer, timeout) != ESP_OK) return PANIO_ERR_BUS;
  uint32_t events;
  do {
    xTaskNotifyWait(0, UINT32_MAX, &events, portMAX_DELAY);
  } while (!(events & RECEIVED) && esp_timer_get_time() < deadline);
  esp_timer_stop(p->timer);
  if (!(events & RECEIVED) || !p->used) return PANIO_ERR_TIMEOUT;
  return p->overrun ? PANIO_ERR_OVERRUN : PANIO_OK;
}

static esp_err_t transmit(pulse_t *p) {
  const request_t *r = &p->job;
  rmt_transmit_config_t cfg = {.flags.eot_level = r->idle};
  /* A short open-drain strobe can be stretched by a 1-Wire slave without a new edge. */
  if (r->rx && r->idle && r->length == 1 && r->tx[0] < r->idle_ticks) {
    p->skip = r->tx[0];
    p->armed = arm(p);
    if (p->armed != ESP_OK) return p->armed;
  }
  esp_err_t status = rmt_transmit(p->tx, p->encoder, r->tx, r->length * sizeof(*r->tx), &cfg);
  if (status == ESP_OK) status = rmt_tx_wait_all_done(p->tx, -1);
  return status;
}

static panio_err_t run(pulse_t *p) {
  const request_t *r = &p->job;
  p->skip = 0;
  p->used = 0;
  p->overrun = false;
  p->armed = ESP_ERR_INVALID_STATE;
  esp_err_t status = r->rx ? setup_rx(p) : ESP_OK;
  if (status == ESP_OK && r->tx) status = setup_tx(p);
  if (status == ESP_ERR_INVALID_ARG) return PANIO_ERR_INVALID;
  if (status != ESP_OK) return PANIO_ERR_BUSY;
  if (r->tx) status = transmit(p);
  else p->armed = arm(p);
  if (status != ESP_OK || (r->rx && p->armed != ESP_OK)) return PANIO_ERR_BUS;
  return r->rx ? await_capture(p) : PANIO_OK;
}

static void pulse_worker(void *arg) {
  pulse_t *p = arg;
  for (;;) {
    uint32_t events;
    xTaskNotifyWait(0, UINT32_MAX, &events, portMAX_DELAY);
    if (!(events & START)) continue;
    panio_err_t status = run(p);
    release(p);
    uint8_t task = p->job.task;
    if (p->job.count) *p->job.count = status == PANIO_OK ? p->used : 0;
    if (p->job.error) *p->job.error = status;
    p->busy = false;
    panio_esp32_push((uint8_t)xPortGetCoreID(),
                     (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task});
  }
}

static panio_err_t submit(request_t r) {
  if (!r.hz || r.pin >= GPIO_NUM_MAX || !GPIO_IS_VALID_GPIO(r.pin)) return PANIO_ERR_INVALID;
  if (r.tx) {
    if (!GPIO_IS_VALID_OUTPUT_GPIO(r.pin) || !r.length) return PANIO_ERR_INVALID;
    for (size_t i = 0; i < r.length; i++)
      if (!PANIO_PULSE_TICKS(r.tx[i])) return PANIO_ERR_INVALID;
  }
  if (r.rx && (!r.cap || !r.count || !r.idle_ticks || r.idle_ticks > 32767 || !r.timeout_ms))
    return PANIO_ERR_INVALID;
  uint8_t core = (uint8_t)xPortGetCoreID();
  pulse_t *p = &ports[core];
  if (p->busy) return PANIO_ERR_BUSY;
  if (!p->timer) {
    esp_timer_create_args_t timer = {.callback = expired, .arg = p, .name = "pulse"};
    if (esp_timer_create(&timer, &p->timer) != ESP_OK) return PANIO_ERR_BUSY;
  }
  if (!p->worker && xTaskCreatePinnedToCore(pulse_worker, "panio_rmt", 4096, p, 10,
                                            &p->worker, core) != pdPASS) return PANIO_ERR_BUSY;
  p->job = r;
  p->busy = true;
  xTaskNotify(p->worker, START, eSetBits);
  return PANIO_OK;
}

panio_err_t panio_hal_pulse_tx_async(uint8_t pin, uint32_t hz, uint32_t carrier, bool idle,
                                     const uint16_t *tx, uint16_t length, uint8_t task,
                                     panio_err_t *error) {
  if (!tx) return PANIO_ERR_INVALID;
  return submit((request_t){.pin = pin, .hz = hz, .carrier = carrier, .idle = idle,
                            .tx = tx, .length = length, .task = task, .error = error});
}

panio_err_t panio_hal_pulse_rx_async(uint8_t pin, uint32_t hz, bool idle, uint16_t idle_ticks,
                                     uint32_t timeout, uint16_t *rx, uint16_t cap, uint16_t *count,
                                     uint8_t task, panio_err_t *error) {
  if (!rx) return PANIO_ERR_INVALID;
  return submit((request_t){.pin = pin, .hz = hz, .idle = idle, .idle_ticks = idle_ticks,
                            .timeout_ms = timeout, .rx = rx, .cap = cap, .count = count,
                            .task = task, .error = error});
}

panio_err_t panio_hal_pulse_tx_rx_async(uint8_t pin, uint32_t hz, bool idle, const uint16_t *tx,
                                        uint16_t length, uint16_t idle_ticks, uint32_t timeout,
                                        uint16_t *rx, uint16_t cap, uint16_t *count,
                                        uint8_t task, panio_err_t *error) {
  if (!tx || !rx) return PANIO_ERR_INVALID;
  return submit((request_t){.pin = pin, .hz = hz, .idle = idle, .tx = tx, .length = length,
                            .idle_ticks = idle_ticks, .timeout_ms = timeout, .rx = rx,
                            .cap = cap, .count = count, .task = task, .error = error});
}

#endif
