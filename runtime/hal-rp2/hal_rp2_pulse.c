#if defined(PANIO_USE_PULSE) && PANIO_USE_PULSE

#include "hal_rp2_internal.h"
#include "panio_pulse_proto.h"
#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/gpio.h"
#include "hardware/irq.h"
#include "hardware/pio.h"
#include "hardware/sync.h"
#include "hardware/timer.h"
#include <string.h>

/* Eight cycles per tick, including the pull and branches. Y counts TX halves, then
 * holds the RX idle limit. A single SM releases the wire and starts sampling. */
enum { RELEASE = 10, WAIT = 11, FIRST = 12, LOW = 13, HIGH = 19, DONE = 25 };

static const uint16_t instructions[] = {
    0x80a0, /*  0 pull block */
    0x602f, /*  1 out x, 15 */
    0x0043, /*  2 jmp x--, 3 */
    0x6001, /*  3 out pins, 1 */
    0x0046, /*  4 jmp x--, 6 */
    0x0108, /*  5 jmp 8 [1] */
    0x0746, /*  6 jmp x--, 6 [7] */
    0xa142, /*  7 nop [1] */
    0x0080, /*  8 jmp y--, 0 */
    0xa246, /*  9 mov y, isr [2] */
    0xe780, /* 10 set pindirs, 0 [7] */
    0x2520, /* 11 wait 0 pin 0 [5] */
    0x000d, /* 12 jmp low */
    0xa022, /* 13 low: mov x, y */
    0x00d1, /* 14 jmp pin, 17 */
    0x064e, /* 15 jmp x--, 14 [6] */
    0x0019, /* 16 jmp done */
    0xa0c1, /* 17 mov isr, x */
    0x8400, /* 18 push noblock [4] */
    0xa022, /* 19 high: mov x, y */
    0x00d8, /* 20 jmp pin, 24 */
    0xa0c1, /* 21 mov isr, x */
    0x8300, /* 22 push noblock [3] */
    0x000d, /* 23 jmp low */
    0x0654, /* 24 jmp x--, 20 [6] */
    0xc030, /* 25 done: irq wait 0 rel */
};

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

#define CHUNK 64
typedef struct {
  uint32_t period, mark;
  uint16_t index, left;
  bool high;
  panio_pulse_t words[2][CHUNK];
  uint bank, ready;
} carrier_t;

typedef struct {
  request_t job;
  volatile bool busy;
  PIO pio;
  uint sm, offset;
  int tx_dma, rx_dma, alarm;
  uint16_t code[DONE + 1];
  pio_program_t program;
  carrier_t wave;
} pulse_t;

static pulse_t ports[PANIO_CORES];

static void make_program(pulse_t *p) {
  memcpy(p->code, instructions, sizeof instructions);
  uint length = DONE + 1;
  if (!p->job.rx) {
    p->code[RELEASE] = pio_encode_set(pio_pins, p->job.idle);
    p->code[WAIT] = pio_encode_irq_wait(true, 0);
    length = WAIT + 1;
  } else if (!p->job.idle) {
    p->code[WAIT] = pio_encode_wait_pin(true, 0) | pio_encode_delay(5);
    p->code[FIRST] = pio_encode_jmp(HIGH);
  }
  p->program = (pio_program_t){.instructions = p->code, .length = length, .origin = -1};
}

static void preload(pulse_t *p, enum pio_src_dest reg, uint32_t word) {
  pio_sm_put(p->pio, p->sm, word);
  pio_sm_exec(p->pio, p->sm, pio_encode_pull(false, true));
  pio_sm_exec(p->pio, p->sm, pio_encode_mov(reg, pio_osr));
}

static void configure(pulse_t *p, float divider, uint32_t length) {
  const request_t *r = &p->job;
  pio_sm_config c = pio_get_default_sm_config();
  sm_config_set_out_pins(&c, r->pin, 1);
  sm_config_set_set_pins(&c, r->pin, 1);
  sm_config_set_in_pins(&c, r->pin);
  sm_config_set_jmp_pin(&c, r->pin);
  sm_config_set_out_shift(&c, true, false, 32);
  sm_config_set_clkdiv(&c, divider);
  sm_config_set_wrap(&c, p->offset, p->offset + p->program.length - 1);
  pio_sm_init(p->pio, p->sm, p->offset + (r->tx ? 0 : WAIT), &c);
  pio_sm_exec(p->pio, p->sm, pio_encode_set(pio_pins, r->idle));
  pio_sm_exec(p->pio, p->sm, pio_encode_set(pio_pindirs, r->tx != NULL));
  if (r->rx) preload(p, r->tx ? pio_isr : pio_y, r->idle_ticks - 1);
  if (r->tx) preload(p, pio_y, length - 1);
  if (r->rx) gpio_set_pulls(r->pin, r->idle, !r->idle);
  pio_gpio_init(p->pio, r->pin);
}

/* Only carrier marks need expansion. Ordinary trains DMA directly from the caller. */
static uint32_t expanded(const carrier_t *wave, panio_pulse_t pulse) {
  if (!wave->period || !PANIO_PULSE_LEVEL(pulse)) return 1;
  uint ticks = PANIO_PULSE_TICKS(pulse), tail = ticks % wave->period;
  return 2 * (ticks / wave->period) + (tail != 0) + (tail > wave->mark);
}

static uint fill(pulse_t *p, uint bank) {
  carrier_t *w = &p->wave;
  uint n = 0;
  while (n < CHUNK && (w->left || w->index < p->job.length)) {
    if (!w->left) {
      panio_pulse_t pulse = p->job.tx[w->index++];
      if (!PANIO_PULSE_LEVEL(pulse)) {
        w->words[bank][n++] = pulse;
        continue;
      }
      w->left = PANIO_PULSE_TICKS(pulse);
      w->high = true;
    }
    uint ticks = w->high ? w->mark : w->period - w->mark;
    if (ticks > w->left) ticks = w->left;
    w->words[bank][n++] = PANIO_PULSE(w->high, ticks);
    w->left -= ticks;
    w->high = !w->high;
  }
  return n;
}

static void carrier_next(uint8_t channel, void *ctx) {
  pulse_t *p = ctx;
  carrier_t *w = &p->wave;
  if (!w->ready) return;
  dma_channel_transfer_from_buffer_now(channel, w->words[w->bank], w->ready);
  w->bank ^= 1;
  w->ready = fill(p, w->bank);
}

static void start_dma(pulse_t *p) {
  const request_t *r = &p->job;
  if (r->rx) {
    dma_channel_config c = dma_channel_get_default_config(p->rx_dma);
    channel_config_set_dreq(&c, pio_get_dreq(p->pio, p->sm, false));
    channel_config_set_transfer_data_size(&c, DMA_SIZE_16);
    channel_config_set_read_increment(&c, false);
    channel_config_set_write_increment(&c, true);
    dma_channel_configure(p->rx_dma, &c, r->rx, &p->pio->rxf[p->sm], r->cap, true);
  }
  if (!r->tx) return;
  dma_channel_config c = dma_channel_get_default_config(p->tx_dma);
  channel_config_set_dreq(&c, pio_get_dreq(p->pio, p->sm, true));
  channel_config_set_transfer_data_size(&c, DMA_SIZE_16);
  dma_channel_configure(p->tx_dma, &c, &p->pio->txf[p->sm], r->tx, r->length, !r->carrier);
  if (r->carrier) {
    p->wave.ready = fill(p, 0);
    carrier_next(p->tx_dma, p);
  }
}

static void release(pulse_t *p) {
  if (p->alarm >= 0) {
    hardware_alarm_cancel(p->alarm);
    hardware_alarm_set_callback(p->alarm, NULL);
    hardware_alarm_unclaim(p->alarm);
  }
  if (p->tx_dma >= 0) panio_rp2_dma_release(p->tx_dma);
  if (p->rx_dma >= 0) panio_rp2_dma_release(p->rx_dma);
  panio_rp2_pio_release(&p->program, p->pio, p->sm, p->offset);
  p->busy = false;
}

static panio_err_t unpack(pulse_t *p) {
  const request_t *r = &p->job;
  uint count = r->cap - dma_channel_hw_addr(p->rx_dma)->transfer_count;
  if (!pio_sm_is_rx_fifo_empty(p->pio, p->sm)) return PANIO_ERR_OVERRUN;
  if (!count) return PANIO_ERR_TIMEOUT;
  bool level = !r->idle;
  for (uint i = 0; i < count; i++) {
    r->rx[i] = PANIO_PULSE(level, r->idle_ticks - r->rx[i]);
    level = !level;
  }
  *r->count = count;
  return PANIO_OK;
}

static void on_pio(void);

static void finish(pulse_t *p, panio_err_t status) {
  const request_t *r = &p->job;
  uint core = get_core_num(), irq = pio_get_irq_num(p->pio, core);
  irq_set_enabled(irq, false);
  pio_set_irqn_source_enabled(p->pio, core, pis_interrupt0 + p->sm, false);
  pio_sm_set_enabled(p->pio, p->sm, false);
  pio_interrupt_clear(p->pio, p->sm);
  irq_clear(irq);
  irq_remove_handler(irq, on_pio);
  if (r->rx) {
    *r->count = 0;
    if (status == PANIO_OK) status = unpack(p);
  }
  gpio_put(r->pin, r->idle);
  gpio_set_dir(r->pin, !r->rx);
  gpio_set_function(r->pin, GPIO_FUNC_SIO);
  if (r->error) *r->error = status;
  uint8_t task = r->task;
  release(p);
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task});
}

static void on_pio(void) {
  pulse_t *p = &ports[get_core_num()];
  if (p->busy && pio_interrupt_get(p->pio, p->sm)) finish(p, PANIO_OK);
}

static void on_timeout(uint alarm) {
  pulse_t *p = &ports[get_core_num()];
  if (p->busy && p->alarm == (int)alarm) finish(p, PANIO_ERR_TIMEOUT);
}

static void enable_irq(pulse_t *p) {
  uint core = get_core_num();
  uint irq = pio_get_irq_num(p->pio, core);
  irq_set_exclusive_handler(irq, on_pio);
  pio_interrupt_clear(p->pio, p->sm);
  pio_set_irqn_source_enabled(p->pio, core, pis_interrupt0 + p->sm, true);
  irq_set_enabled(irq, true);
}

static bool claim(pulse_t *p) {
  if (!panio_rp2_pio_claim(&p->program, &p->pio, &p->sm, &p->offset)) return false;
  if (irq_has_handler(pio_get_irq_num(p->pio, get_core_num()))) {
    release(p);
    return false;
  }
  if (p->job.tx) p->tx_dma = panio_rp2_dma_claim(p->job.carrier ? carrier_next : NULL, p);
  if (p->job.rx) {
    p->rx_dma = panio_rp2_dma_claim(NULL, NULL);
    p->alarm = hardware_alarm_claim_unused(false);
    if (p->alarm >= 0) hardware_alarm_set_callback(p->alarm, on_timeout);
  }
  if ((p->job.tx && p->tx_dma < 0) || (p->job.rx && (p->rx_dma < 0 || p->alarm < 0))) {
    release(p);
    return false;
  }
  return true;
}

static panio_err_t submit(request_t r) {
  if (r.pin >= NUM_BANK0_GPIOS || !r.hz || (r.tx && !r.length)) return PANIO_ERR_INVALID;
  if (r.rx && (!r.cap || !r.count || !r.idle_ticks || r.idle_ticks > 32767 || !r.timeout_ms))
    return PANIO_ERR_INVALID;
  float divider = (float)clock_get_hz(clk_sys) / (8.0f * r.hz);
  if (divider < 1 || divider >= 65536) return PANIO_ERR_INVALID;
  pulse_t *p = &ports[get_core_num()];
  if (p->busy) return PANIO_ERR_BUSY;
  *p = (pulse_t){.job = r, .alarm = -1, .tx_dma = -1, .rx_dma = -1};
  if (r.carrier) {
    p->wave.period = (r.hz + r.carrier / 2) / r.carrier;
    if (p->wave.period < 3) return PANIO_ERR_INVALID;
    p->wave.mark = (p->wave.period + 1) / 3;
  }
  uint64_t ticks = 0;
  uint32_t length = 0;
  for (uint i = 0; i < r.length; i++) {
    if (!PANIO_PULSE_TICKS(r.tx[i])) return PANIO_ERR_INVALID;
    ticks += PANIO_PULSE_TICKS(r.tx[i]);
    length += expanded(&p->wave, r.tx[i]);
  }
  make_program(p);
  if (!claim(p)) return PANIO_ERR_BUSY;
  configure(p, divider, length);
  start_dma(p);
  enable_irq(p);
  uint64_t timeout = (uint64_t)r.timeout_ms * 1000 + (ticks * 1000000 + r.hz - 1) / r.hz;
  uint32_t irq = save_and_disable_interrupts();
  p->busy = true;
  if (r.rx && hardware_alarm_set_target(p->alarm, from_us_since_boot(time_us_64() + timeout)))
    hardware_alarm_force_irq(p->alarm);
  pio_sm_set_enabled(p->pio, p->sm, true);
  restore_interrupts(irq);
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
