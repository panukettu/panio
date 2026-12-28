#if defined(PANIO_USE_AUDIO) && PANIO_USE_AUDIO

#include "hal_rp2_internal.h"
#include "panio_pdm_cic.h"
#include "hardware/claim.h"
#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/gpio.h"
#include "hardware/pio.h"
#include "hardware/sync.h"
#include "hardware/timer.h"

#define AUDIO_SLOTS 2
#define PDM_CHUNK 32
#define WORDS_PER_SAMPLE (PANIO_PDM_CIC_OSR / 32)

/* BCLK is side-set. SET changes WS on the falling edge one bit before the next MSB. */
static const uint16_t i2s_tx[] = {
    0x6101, /* out pins, 1   side 0 [1] */
    0x1140, /* jmp x--, 0    side 1 [1] */
    0xe001, /* set pins, 1   side 0 */
    0x6001, /* out pins, 1   side 0 */
    0xf12e, /* set x, 14     side 1 [1] */
    0x6101, 0x1145, 0xe000, 0x6001, 0xf12e,
};

#define I2S_LEFT \
    0xa142, /* nop           side 0 [1] */ \
    0x5001, /* in pins, 1    side 1 */ \
    0x1040, /* jmp x--, 0    side 1 */ \
    0xe101, /* set pins, 1   side 0 [1] */ \
    0x5001, /* in pins, 1    side 1 */ \
    0xf02e  /* set x, 14     side 1 */

static const uint16_t i2s_rx[] = {
    I2S_LEFT, 0xa142, 0x5001, 0x1046, 0xe100, 0x5001, 0xf02e,
};
static const uint16_t i2s_mono[] = {
    I2S_LEFT, 0xa142, 0xb042, 0x1046, 0xe100, 0xb042, 0xf02e,
};
static const uint16_t pdm_rx[] = {
    0xa042, /* nop           side 0 */
    0x5001, /* in pins, 1    side 1 */
};

#define PROGRAM(code) {.instructions = code, .length = sizeof(code) / sizeof(uint16_t), .origin = -1}
static const pio_program_t tx_program = PROGRAM(i2s_tx);
static const pio_program_t rx_program = PROGRAM(i2s_rx);
static const pio_program_t mono_program = PROGRAM(i2s_mono);
static const pio_program_t pdm_program = PROGRAM(pdm_rx);

typedef struct {
  const pio_program_t *program;
  PIO pio;
  uint sm, offset;
  int dma;
  uint8_t core, task;
  bool reserved, open;
  volatile bool busy;
  panio_audio_cfg_t cfg;
  panio_err_t *error;
  panio_pdm_cic_t cic;
  uint32_t raw[2][PDM_CHUNK * WORDS_PER_SAMPLE];
  uint8_t bank;
  uint16_t remaining;
  int16_t *pcm;
} audio_t;

static audio_t slots[AUDIO_SLOTS];

static const pio_program_t *select_program(const panio_audio_cfg_t *cfg) {
  if (!cfg || !cfg->sample_rate_hz || cfg->clk_pin >= NUM_BANK0_GPIOS ||
      cfg->data_pin >= NUM_BANK0_GPIOS || cfg->data_pin == cfg->clk_pin) return NULL;
  if (cfg->mode == PANIO_AUDIO_PDM_RX) return cfg->channels == 1 ? &pdm_program : NULL;
  if (cfg->ws_pin >= NUM_BANK0_GPIOS || cfg->ws_pin == cfg->clk_pin ||
      cfg->ws_pin == cfg->data_pin || (cfg->channels != 1 && cfg->channels != 2)) return NULL;
  if (cfg->mode == PANIO_AUDIO_I2S_TX) return &tx_program;
  if (cfg->mode != PANIO_AUDIO_I2S_RX) return NULL;
  return cfg->channels == 1 ? &mono_program : &rx_program;
}

static void audio_gpio(audio_t *s, uint pin, bool output) {
  pio_sm_set_consecutive_pindirs(s->pio, s->sm, pin, 1, output);
  pio_gpio_init(s->pio, pin);
}

static void setup_pio(audio_t *s, float divider) {
  const panio_audio_cfg_t *cfg = &s->cfg;
  bool tx = cfg->mode == PANIO_AUDIO_I2S_TX, pdm = cfg->mode == PANIO_AUDIO_PDM_RX;
  pio_sm_config c = pio_get_default_sm_config();
  sm_config_set_clkdiv(&c, divider);
  sm_config_set_wrap(&c, s->offset, s->offset + s->program->length - 1);
  sm_config_set_sideset(&c, 1, false, false);
  sm_config_set_sideset_pins(&c, cfg->clk_pin);
  sm_config_set_fifo_join(&c, tx ? PIO_FIFO_JOIN_TX : PIO_FIFO_JOIN_RX);
  if (!pdm) sm_config_set_set_pins(&c, cfg->ws_pin, 1);
  if (tx) {
    sm_config_set_out_pins(&c, cfg->data_pin, 1);
    /* Narrow DMA writes replicate the sample in both halves of the FIFO word. */
    sm_config_set_out_shift(&c, false, true, cfg->channels == 1 ? 32 : 16);
  } else {
    sm_config_set_in_pins(&c, cfg->data_pin);
    sm_config_set_in_shift(&c, pdm, true, pdm ? 32 : 16);
  }
  audio_gpio(s, cfg->clk_pin, true);
  audio_gpio(s, cfg->data_pin, tx);
  if (!pdm) audio_gpio(s, cfg->ws_pin, true);
  pio_sm_init(s->pio, s->sm, s->offset, &c);
  if (!pdm) {
    pio_sm_exec(s->pio, s->sm, pio_encode_set(pio_pins, 0));
    pio_sm_exec(s->pio, s->sm, pio_encode_set(pio_x, 14));
  }
}

static void pdm_start(audio_t *s) {
  uint samples = s->remaining < PDM_CHUNK ? s->remaining : PDM_CHUNK;
  dma_channel_transfer_to_buffer_now(s->dma, s->raw[s->bank], samples * WORDS_PER_SAMPLE);
}

static void pdm_complete(audio_t *s) {
  uint samples = s->remaining < PDM_CHUNK ? s->remaining : PDM_CHUNK;
  const uint8_t *raw = (const uint8_t *)s->raw[s->bank];
  s->remaining -= samples;
  s->bank ^= 1;
  if (s->remaining) pdm_start(s);
  size_t bytes = samples * (PANIO_PDM_CIC_OSR / 8);
  s->pcm += panio_pdm_cic_process(&s->cic, raw, bytes, s->pcm, samples);
}

static void audio_complete(audio_t *s, panio_err_t result) {
  if (s->error) *s->error = result;
  __dmb();
  s->busy = false;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = s->task});
}

static void audio_irq(uint8_t channel, void *ctx) {
  (void)channel;
  audio_t *s = ctx;
  if (s->cfg.mode == PANIO_AUDIO_PDM_RX) {
    pdm_complete(s);
    if (s->remaining) return;
  }
  audio_complete(s, PANIO_OK);
}

static void setup_dma(audio_t *s) {
  bool tx = s->cfg.mode == PANIO_AUDIO_I2S_TX, pdm = s->cfg.mode == PANIO_AUDIO_PDM_RX;
  dma_channel_config c = dma_channel_get_default_config(s->dma);
  channel_config_set_dreq(&c, pio_get_dreq(s->pio, s->sm, tx));
  channel_config_set_transfer_data_size(&c, pdm ? DMA_SIZE_32 : DMA_SIZE_16);
  channel_config_set_read_increment(&c, tx);
  channel_config_set_write_increment(&c, !tx);
  dma_channel_configure(s->dma, &c, tx ? &s->pio->txf[s->sm] : NULL,
                        tx ? NULL : &s->pio->rxf[s->sm], 0, false);
}

static void release(audio_t *s) {
  if (s->dma >= 0) panio_rp2_dma_release(s->dma);
  if (s->pio) panio_rp2_pio_release(s->program, s->pio, s->sm, s->offset);
  uint32_t lock = hw_claim_lock();
  *s = (audio_t){0};
  hw_claim_unlock(lock);
}

panio_err_t panio_hal_audio_open(uint8_t slot, const panio_audio_cfg_t *cfg) {
  const pio_program_t *program = select_program(cfg);
  if (slot >= AUDIO_SLOTS || !program) return PANIO_ERR_INVALID;
  /* 32 I2S bits at four cycles, or 64 PDM bits at two cycles. */
  float divider = (float)clock_get_hz(clk_sys) / (128.0f * cfg->sample_rate_hz);
  if (divider < 1 || divider >= 65536) return PANIO_ERR_INVALID;
  audio_t *s = &slots[slot];
  uint32_t lock = hw_claim_lock();
  bool taken = s->reserved;
  if (!taken) *s = (audio_t){.reserved = true, .core = get_core_num(), .cfg = *cfg,
                            .program = program, .dma = -1};
  hw_claim_unlock(lock);
  if (taken) return PANIO_ERR_BUSY;
  if (!panio_rp2_pio_claim(program, &s->pio, &s->sm, &s->offset)) {
    s->pio = NULL;
    release(s);
    return PANIO_ERR_BUSY;
  }
  s->dma = panio_rp2_dma_claim(audio_irq, s);
  if (s->dma < 0) {
    release(s);
    return PANIO_ERR_BUSY;
  }
  if (cfg->mode == PANIO_AUDIO_PDM_RX) panio_pdm_cic_init(&s->cic, false, true);
  setup_pio(s, divider);
  setup_dma(s);
  s->open = true;
  return PANIO_OK;
}

void panio_hal_audio_close(uint8_t slot) {
  if (slot >= AUDIO_SLOTS) return;
  audio_t *s = &slots[slot];
  if (!s->open || s->core != get_core_num()) return;
  dma_irqn_set_channel_enabled(s->core, s->dma, false);
  if (s->busy) {
    dma_channel_abort(s->dma);
    audio_complete(s, PANIO_ERR_BUS);
  } else if (s->cfg.mode == PANIO_AUDIO_I2S_TX && (s->pio->ctrl & (1u << s->sm))) {
    /* DMA completion leaves up to eight words in the TX FIFO. */
    uint32_t stalled = 1u << (PIO_FDEBUG_TXSTALL_LSB + s->sm);
    uint64_t deadline = time_us_64() + 10000000u / s->cfg.sample_rate_hz + 1;
    s->pio->fdebug = stalled;
    while (!(s->pio->fdebug & stalled) && time_us_64() < deadline) tight_loop_contents();
  }
  pio_sm_set_enabled(s->pio, s->sm, false);
  gpio_deinit(s->cfg.clk_pin);
  gpio_deinit(s->cfg.data_pin);
  if (s->cfg.mode != PANIO_AUDIO_PDM_RX) gpio_deinit(s->cfg.ws_pin);
  release(s);
}

static panio_err_t submit(uint8_t slot, int16_t *in, const int16_t *out, uint16_t count,
                          uint8_t task, panio_err_t *error) {
  if (slot >= AUDIO_SLOTS || !count || (!in && !out)) return PANIO_ERR_INVALID;
  audio_t *s = &slots[slot];
  if (!s->open || s->core != get_core_num() || count % s->cfg.channels ||
      (out != NULL) != (s->cfg.mode == PANIO_AUDIO_I2S_TX)) return PANIO_ERR_INVALID;
  if (s->busy) return PANIO_ERR_BUSY;
  s->task = task;
  s->error = error;
  s->busy = true;
  if (out) dma_channel_transfer_from_buffer_now(s->dma, out, count);
  else if (s->cfg.mode == PANIO_AUDIO_I2S_RX) dma_channel_transfer_to_buffer_now(s->dma, in, count);
  else {
    s->pcm = in;
    s->remaining = count;
    pdm_start(s);
  }
  pio_sm_set_enabled(s->pio, s->sm, true);
  return PANIO_OK;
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
