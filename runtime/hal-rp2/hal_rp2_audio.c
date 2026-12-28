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
#include <string.h>

#define AUDIO_SLOTS 2
#define BANK_BITS 8
#define BANK_BYTES (1u << BANK_BITS)
#define PCM_SAMPLES (BANK_BYTES / sizeof(int16_t))
#define PDM_SAMPLES (BANK_BYTES * 8 / PANIO_PDM_CIC_OSR)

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

typedef union {
  int16_t pcm[PCM_SAMPLES];
  uint8_t raw[BANK_BYTES];
} bank_t;

typedef struct {
  _Alignas(BANK_BYTES) bank_t banks[2];
  int16_t queue[2 * PCM_SAMPLES];
  uint used;
  const pio_program_t *program;
  PIO pio;
  uint sm, offset;
  int dma[2];
  uint8_t core, task;
  bool reserved, open;
  volatile bool busy;
  panio_audio_cfg_t cfg;
  panio_err_t *error;
  panio_pdm_cic_t cic;
  volatile uint8_t tail;
  uint16_t remaining;
  int16_t *input;
  const int16_t *output;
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

static void audio_complete(audio_t *s, panio_err_t result) {
  if (s->error) *s->error = result;
  __dmb();
  s->busy = false;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = s->task});
}

static void consume(audio_t *s, uint count) {
  s->used -= count;
  memmove(s->queue, s->queue + count, s->used * sizeof(int16_t));
}

static void service_request(audio_t *s) {
  if (!s->busy) return;
  uint n = s->output ? PCM_SAMPLES - s->used : s->used;
  if (n > s->remaining) n = s->remaining;
  if (!n) return;
  if (s->output) {
    memcpy(s->queue + s->used, s->output, n * sizeof(int16_t));
    s->used += n;
    s->output += n;
    /* One interrupt to enqueue this bank, then two until it finishes. */
    s->tail = 3;
  } else {
    memcpy(s->input, s->queue, n * sizeof(int16_t));
    consume(s, n);
    s->input += n;
  }
  s->remaining -= n;
  if (!s->remaining) audio_complete(s, PANIO_OK);
}

static void capture_bank(audio_t *s, const bank_t *bank) {
  bool pdm = s->cfg.mode == PANIO_AUDIO_PDM_RX;
  uint samples = pdm ? PDM_SAMPLES : PCM_SAMPLES;
  uint capacity = 2 * PCM_SAMPLES;
  if (s->used + samples > capacity) consume(s, s->used + samples - capacity);
  int16_t *dst = s->queue + s->used;
  if (pdm) panio_pdm_cic_process(&s->cic, bank->raw, BANK_BYTES, dst, samples);
  else memcpy(dst, bank->pcm, BANK_BYTES);
  s->used += samples;
}

static void audio_irq(uint8_t channel, void *ctx) {
  audio_t *s = ctx;
  bank_t *bank = &s->banks[channel == s->dma[1]];
  if (s->cfg.mode == PANIO_AUDIO_I2S_TX) {
    memcpy(bank->pcm, s->queue, s->used * sizeof(int16_t));
    memset(bank->pcm + s->used, 0, (PCM_SAMPLES - s->used) * sizeof(int16_t));
    s->used = 0;
    if (s->tail) s->tail--;
  } else {
    capture_bank(s, bank);
  }
  service_request(s);
  __dmb();
}

static void setup_dma(audio_t *s, uint bank) {
  bool tx = s->cfg.mode == PANIO_AUDIO_I2S_TX, pdm = s->cfg.mode == PANIO_AUDIO_PDM_RX;
  int ch = s->dma[bank];
  dma_channel_config c = dma_channel_get_default_config(ch);
  channel_config_set_dreq(&c, pio_get_dreq(s->pio, s->sm, tx));
  channel_config_set_transfer_data_size(&c, pdm ? DMA_SIZE_32 : DMA_SIZE_16);
  channel_config_set_read_increment(&c, tx);
  channel_config_set_write_increment(&c, !tx);
  /* Hardware wraps the bank address and starts its peer before the IRQ. */
  channel_config_set_ring(&c, !tx, BANK_BITS);
  channel_config_set_chain_to(&c, s->dma[bank ^ 1]);
  void *buffer = &s->banks[bank];
  dma_channel_configure(ch, &c, tx ? &s->pio->txf[s->sm] : buffer,
                        tx ? buffer : &s->pio->rxf[s->sm],
                        pdm ? BANK_BYTES / sizeof(uint32_t) : PCM_SAMPLES, false);
}

static void release(audio_t *s) {
  for (uint i = 0; i < 2; i++)
    if (s->dma[i] >= 0) panio_rp2_dma_release(s->dma[i]);
  if (s->pio) panio_rp2_pio_release(s->program, s->pio, s->sm, s->offset);
  uint32_t lock = hw_claim_lock();
  memset(s, 0, sizeof *s);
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
  s->reserved = true;
  hw_claim_unlock(lock);
  if (taken) return PANIO_ERR_BUSY;
  s->core = get_core_num();
  s->cfg = *cfg;
  s->program = program;
  s->dma[0] = s->dma[1] = -1;
  if (!panio_rp2_pio_claim(program, &s->pio, &s->sm, &s->offset)) {
    s->pio = NULL;
    release(s);
    return PANIO_ERR_BUSY;
  }
  for (uint i = 0; i < 2; i++) {
    s->dma[i] = panio_rp2_dma_claim(audio_irq, s);
    if (s->dma[i] < 0) {
      release(s);
      return PANIO_ERR_BUSY;
    }
  }
  if (cfg->mode == PANIO_AUDIO_PDM_RX) panio_pdm_cic_init(&s->cic, false, true);
  setup_pio(s, divider);
  setup_dma(s, 0);
  setup_dma(s, 1);
  dma_channel_start(s->dma[0]);
  pio_sm_set_enabled(s->pio, s->sm, true);
  s->open = true;
  return PANIO_OK;
}

static bool stop_dma(audio_t *s) {
  uint32_t irq = save_and_disable_interrupts();
  bool drain = !s->busy && s->cfg.mode == PANIO_AUDIO_I2S_TX;
  if (drain && s->tail) {
    restore_interrupts(irq);
    uint frames = 3 * PCM_SAMPLES / s->cfg.channels;
    uint64_t deadline = time_us_64() + frames * 1000000u / s->cfg.sample_rate_hz + 1;
    while (s->tail && time_us_64() < deadline) tight_loop_contents();
    irq = save_and_disable_interrupts();
  }
  /* RP2350-E5 requires both chained channels disabled before either abort. */
  for (uint i = 0; i < 2; i++) {
    int ch = s->dma[i];
    dma_irqn_set_channel_enabled(s->core, ch, false);
    hw_clear_bits(&dma_channel_hw_addr(ch)->al1_ctrl, DMA_CH0_CTRL_TRIG_EN_BITS);
  }
  restore_interrupts(irq);
  for (uint i = 0; i < 2; i++) dma_channel_abort(s->dma[i]);
  return drain;
}

void panio_hal_audio_close(uint8_t slot) {
  if (slot >= AUDIO_SLOTS) return;
  audio_t *s = &slots[slot];
  if (!s->open || s->core != get_core_num()) return;
  bool drain = stop_dma(s);
  if (s->busy) {
    audio_complete(s, PANIO_ERR_BUS);
  } else if (drain) {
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
  uint32_t irq = save_and_disable_interrupts();
  s->task = task;
  s->error = error;
  s->busy = true;
  s->input = in;
  s->output = out;
  s->remaining = count;
  service_request(s);
  restore_interrupts(irq);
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
