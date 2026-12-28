#if defined(PANIO_USE_AUDIO) && PANIO_USE_AUDIO

#include "hal_esp32_internal.h"
#include "panio_pdm_cic.h"
#include "driver/gpio.h"
#include "driver/i2s_std.h"
#include "driver/i2s_pdm.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "soc/soc_caps.h"

#define AUDIO_SLOTS 2
#define IO_TIMEOUT_MS 1000
#define PCM_CHUNK 128

typedef struct {
  i2s_chan_handle_t channel;
  i2s_port_t port;
  TaskHandle_t worker;
  panio_audio_mode_t mode;
  uint32_t sample_rate_hz;
  uint8_t channels, task, core;
  uint16_t count;
  int16_t *input;
  const int16_t *output;
  panio_err_t *error;
  bool reserved, busy, closing, played;
#if !SOC_I2S_SUPPORTS_PDM2PCM
  panio_pdm_cic_t cic;
#endif
} audio_t;

static audio_t slots[AUDIO_SLOTS];

static bool valid_config(const panio_audio_cfg_t *cfg) {
  if (!cfg || !cfg->sample_rate_hz || cfg->sample_rate_hz > UINT32_MAX / PANIO_PDM_CIC_OSR ||
      cfg->clk_pin >= GPIO_NUM_MAX || cfg->data_pin >= GPIO_NUM_MAX ||
      !GPIO_IS_VALID_OUTPUT_GPIO(cfg->clk_pin) || !GPIO_IS_VALID_GPIO(cfg->data_pin) ||
      cfg->data_pin == cfg->clk_pin) return false;
  if (cfg->mode == PANIO_AUDIO_PDM_RX) return cfg->channels == 1;
  if (cfg->mode == PANIO_AUDIO_I2S_TX && !GPIO_IS_VALID_OUTPUT_GPIO(cfg->data_pin)) return false;
  return (cfg->mode == PANIO_AUDIO_I2S_TX || cfg->mode == PANIO_AUDIO_I2S_RX) &&
         (cfg->channels == 1 || cfg->channels == 2) && cfg->ws_pin < GPIO_NUM_MAX &&
         GPIO_IS_VALID_OUTPUT_GPIO(cfg->ws_pin) &&
         cfg->ws_pin != cfg->clk_pin && cfg->ws_pin != cfg->data_pin;
}

static esp_err_t init_standard(audio_t *s, const panio_audio_cfg_t *cfg) {
  bool tx = cfg->mode == PANIO_AUDIO_I2S_TX;
  i2s_slot_mode_t mode = cfg->channels == 1 ? I2S_SLOT_MODE_MONO : I2S_SLOT_MODE_STEREO;
  i2s_std_config_t std = {
      .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(cfg->sample_rate_hz),
      .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, mode),
      .gpio_cfg = {.mclk = I2S_GPIO_UNUSED, .bclk = cfg->clk_pin, .ws = cfg->ws_pin,
                   .dout = tx ? cfg->data_pin : I2S_GPIO_UNUSED,
                   .din = tx ? I2S_GPIO_UNUSED : cfg->data_pin},
  };
  return i2s_channel_init_std_mode(s->channel, &std);
}

static esp_err_t init_pdm(audio_t *s, const panio_audio_cfg_t *cfg) {
#if SOC_I2S_SUPPORTS_PDM_RX
  i2s_pdm_rx_config_t pdm = {
#if SOC_I2S_SUPPORTS_PDM2PCM
      .clk_cfg = I2S_PDM_RX_CLK_DEFAULT_CONFIG(cfg->sample_rate_hz),
      .slot_cfg = I2S_PDM_RX_SLOT_PCM_FMT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO),
#else
      .clk_cfg = I2S_PDM_RX_CLK_DEFAULT_CONFIG(cfg->sample_rate_hz * PANIO_PDM_CIC_OSR),
      .slot_cfg = I2S_PDM_RX_SLOT_RAW_FMT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO),
#endif
      .gpio_cfg = {.clk = cfg->clk_pin, .din = cfg->data_pin},
  };
#if !SOC_I2S_SUPPORTS_PDM2PCM
  panio_pdm_cic_init(&s->cic, true, true);
#endif
  return i2s_channel_init_pdm_rx_mode(s->channel, &pdm);
#else
  (void)s;
  (void)cfg;
  return ESP_ERR_NOT_SUPPORTED;
#endif
}

static bool reserve(uint8_t slot, const panio_audio_cfg_t *cfg) {
  audio_t *s = &slots[slot];
  if (s->reserved) return false;
  i2s_port_t port = cfg->mode == PANIO_AUDIO_PDM_RX ? I2S_NUM_0 : I2S_NUM_AUTO;
#if SOC_I2S_HW_VERSION_1
  const audio_t *other = &slots[slot ^ 1];
  if (port == I2S_NUM_AUTO)
    port = other->reserved && other->port == I2S_NUM_1 ? I2S_NUM_0 : I2S_NUM_1;
  if (other->reserved && other->port == port) return false;
#endif
  *s = (audio_t){.reserved = true, .port = port, .mode = cfg->mode, .channels = cfg->channels,
                 .sample_rate_hz = cfg->sample_rate_hz};
  return true;
}

static esp_err_t open_channel(audio_t *s, const panio_audio_cfg_t *cfg) {
  bool tx = cfg->mode == PANIO_AUDIO_I2S_TX;
  bool pdm = cfg->mode == PANIO_AUDIO_PDM_RX;
  i2s_chan_config_t channel = I2S_CHANNEL_DEFAULT_CONFIG(s->port, I2S_ROLE_MASTER);
  channel.auto_clear_after_cb = tx;
  esp_err_t status = i2s_new_channel(&channel, tx ? &s->channel : NULL, tx ? NULL : &s->channel);
  if (status != ESP_OK) return status;
  status = pdm ? init_pdm(s, cfg) : init_standard(s, cfg);
  if (status == ESP_OK) status = i2s_channel_enable(s->channel);
  if (status != ESP_OK) i2s_del_channel(s->channel);
  return status;
}

static panio_err_t io_result(esp_err_t status, size_t transferred, size_t bytes) {
  if (status == ESP_ERR_TIMEOUT) return PANIO_ERR_TIMEOUT;
  return status == ESP_OK && transferred == bytes ? PANIO_OK : PANIO_ERR_BUS;
}

static bool cancelled(audio_t *s) {
  uint32_t irq = panio_hal_irq_save();
  bool closing = s->closing;
  panio_hal_irq_restore(irq);
  return closing;
}

#if !SOC_I2S_SUPPORTS_PDM2PCM
static panio_err_t read_pdm(audio_t *s) {
  enum { BYTES_PER_SAMPLE = PANIO_PDM_CIC_OSR / 8, CHUNK = 64 };
  uint8_t raw[CHUNK * BYTES_PER_SAMPLE];
  size_t offset = 0;
  while (offset < s->count) {
    if (cancelled(s)) return PANIO_ERR_BUS;
    size_t n = s->count - offset;
    if (n > CHUNK) n = CHUNK;
    size_t bytes = n * BYTES_PER_SAMPLE, received = 0;
    esp_err_t status = i2s_channel_read(s->channel, raw, bytes, &received, IO_TIMEOUT_MS);
    if (status != ESP_OK || received != bytes) return io_result(status, received, bytes);
    if (cancelled(s)) return PANIO_ERR_BUS;
    for (size_t i = 0; i < bytes; i += 2) {
      uint8_t low = raw[i];
      raw[i] = raw[i + 1];
      raw[i + 1] = low;
    }
    offset += panio_pdm_cic_process(&s->cic, raw, bytes, s->input + offset, n);
  }
  return PANIO_OK;
}
#endif

static bool paired(const audio_t *s) {
#if SOC_I2S_HW_VERSION_1
  return s->channels == 1 && s->mode != PANIO_AUDIO_PDM_RX;
#else
  (void)s;
  return false;
#endif
}

static void swap_pairs(int16_t *dst, const int16_t *src, size_t count) {
  for (size_t i = 0; i < count; i += 2) {
    int16_t first = src[i];
    dst[i] = src[i + 1];
    dst[i + 1] = first;
  }
}

static panio_err_t transfer_pcm(audio_t *s, size_t offset, size_t count) {
  size_t bytes = count * sizeof(int16_t), done = 0;
  esp_err_t status;
  if (s->output) {
    const int16_t *src = s->output + offset;
    int16_t bounce[PCM_CHUNK];
    if (paired(s)) {
      swap_pairs(bounce, src, count);
      src = bounce;
    }
    status = i2s_channel_write(s->channel, src, bytes, &done, IO_TIMEOUT_MS);
    if (done) s->played = true;
  } else {
    int16_t *dst = s->input + offset;
    status = i2s_channel_read(s->channel, dst, bytes, &done, IO_TIMEOUT_MS);
    if (paired(s) && status == ESP_OK && done == bytes && !cancelled(s))
      swap_pairs(dst, dst, count);
  }
  return io_result(status, done, bytes);
}

static panio_err_t transfer(audio_t *s) {
#if !SOC_I2S_SUPPORTS_PDM2PCM
  if (s->mode == PANIO_AUDIO_PDM_RX) return read_pdm(s);
#endif
  for (size_t offset = 0; offset < s->count; offset += PCM_CHUNK) {
    if (cancelled(s)) return PANIO_ERR_BUS;
    size_t n = s->count - offset;
    panio_err_t result = transfer_pcm(s, offset, n < PCM_CHUNK ? n : PCM_CHUNK);
    if (result != PANIO_OK) return result;
  }
  return PANIO_OK;
}

static void release_slot(audio_t *s) {
  i2s_del_channel(s->channel);
  uint32_t irq = panio_hal_irq_save();
  *s = (audio_t){0};
  panio_hal_irq_restore(irq);
}

static void audio_worker(void *arg) {
  audio_t *s = arg;
  for (;;) {
    ulTaskNotifyTake(pdFALSE, portMAX_DELAY);
    if (!s->busy) {
      if (s->played) vTaskDelay(pdMS_TO_TICKS(1440u * 1000u / s->sample_rate_hz) + 1);
      i2s_channel_disable(s->channel);
      release_slot(s);
      break;
    }
    panio_err_t status = transfer(s);
    uint32_t irq = panio_hal_irq_save();
    uint8_t task = s->task, core = s->core;
    bool closing = s->closing;
    if (s->error) *s->error = closing ? PANIO_ERR_BUS : status;
    s->busy = false;
    panio_hal_irq_restore(irq);
    if (closing) {
      /* close posts a second notification once disable has returned on the calling core. */
      ulTaskNotifyTake(pdFALSE, portMAX_DELAY);
      release_slot(s);
    }
    panio_esp32_push(core, (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task});
    if (closing) break;
  }
  vTaskDelete(NULL);
}

panio_err_t panio_hal_audio_open(uint8_t slot, const panio_audio_cfg_t *cfg) {
  if (slot >= AUDIO_SLOTS || !valid_config(cfg)) return PANIO_ERR_INVALID;
  audio_t *s = &slots[slot];
  uint32_t irq = panio_hal_irq_save();
  bool acquired = reserve(slot, cfg);
  panio_hal_irq_restore(irq);
  if (!acquired) return PANIO_ERR_BUSY;
  esp_err_t status = open_channel(s, cfg);
  if (status != ESP_OK) {
    irq = panio_hal_irq_save();
    *s = (audio_t){0};
    panio_hal_irq_restore(irq);
    return status == ESP_ERR_INVALID_ARG ? PANIO_ERR_INVALID : PANIO_ERR_BUSY;
  }
  TaskHandle_t worker;
  if (xTaskCreatePinnedToCore(audio_worker, "panio_i2s", 4096, s, 10, &worker,
                              xPortGetCoreID()) != pdPASS) {
    i2s_channel_disable(s->channel);
    release_slot(s);
    return PANIO_ERR_BUSY;
  }
  irq = panio_hal_irq_save();
  s->worker = worker;
  panio_hal_irq_restore(irq);
  return PANIO_OK;
}

void panio_hal_audio_close(uint8_t slot) {
  if (slot >= AUDIO_SLOTS) return;
  audio_t *s = &slots[slot];
  uint32_t irq = panio_hal_irq_save();
  TaskHandle_t worker = s->closing ? NULL : s->worker;
  if (worker) s->closing = true;
  bool busy = s->busy;
  panio_hal_irq_restore(irq);
  if (!worker) return;
  if (busy) i2s_channel_disable(s->channel);
  xTaskNotifyGive(worker);
}

static panio_err_t submit(uint8_t slot, int16_t *in, const int16_t *out, uint16_t count,
                          uint8_t task, panio_err_t *error) {
  if (slot >= AUDIO_SLOTS || (!in && !out) || !count) return PANIO_ERR_INVALID;
  audio_t *s = &slots[slot];
  uint32_t irq = panio_hal_irq_save();
  panio_err_t result = PANIO_OK;
  if (!s->worker || s->closing || (out != NULL) != (s->mode == PANIO_AUDIO_I2S_TX) ||
      count % s->channels || (paired(s) && count % 2)) result = PANIO_ERR_INVALID;
  else if (s->busy) result = PANIO_ERR_BUSY;
  else {
    s->busy = true;
    s->input = in;
    s->output = out;
    s->count = count;
    s->task = task;
    s->core = (uint8_t)xPortGetCoreID();
    s->error = error;
  }
  panio_hal_irq_restore(irq);
  if (result == PANIO_OK) xTaskNotifyGive(s->worker);
  return result;
}

panio_err_t panio_hal_audio_read_async(uint8_t slot, int16_t *samples, uint16_t count,
                                       uint8_t task_id, panio_err_t *out_err) {
  return submit(slot, samples, NULL, count, task_id, out_err);
}

panio_err_t panio_hal_audio_write_async(uint8_t slot, const int16_t *samples, uint16_t count,
                                        uint8_t task_id, panio_err_t *out_err) {
  return submit(slot, NULL, samples, count, task_id, out_err);
}

#endif
