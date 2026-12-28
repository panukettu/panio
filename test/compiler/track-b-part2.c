/* Runs a program of track-b-part2.test.ts for RUN_MS. Prints what the HAL has seen, one line for
 * each call or device, and what the program logged last. The test defines:
 * ANSWERS    what the line answers to each call that listens: the number of pulses, then the pulses
 * VALUE      the bytes of the characteristic that the peripheral has
 * FAILURE    how each operation of the peripheral ends
 * SHOW_HEAP  to print how much of the heap is in use in the end */
#include "harness.h"
#include "panio_heap.h"

enum { RUN_MS = 10000 };

#if defined(PANIO_USE_PULSE) && PANIO_USE_PULSE
#ifdef ANSWERS
static const uint16_t answers[] = {ANSWERS};

static uint16_t next_answer(uint16_t *pulses) {
  static size_t at;
  if (at == sizeof answers / sizeof *answers) return 0;
  uint16_t count = answers[at++];
  memcpy(pulses, &answers[at], count * sizeof *pulses);
  at += count;
  return count;
}
#else
static uint16_t next_answer(uint16_t *pulses) {
  (void)pulses;
  return 0;
}
#endif

static uint16_t answer(uint16_t *pulses) {
  const mock_pulse_t *line = &mock.pulse;
  bool listens = line->timeout_ms != 0;
  printf("%s%s %u %u %u %d", line->tx_count ? "tx" : "", listens ? "rx" : "", line->pin,
         (unsigned)line->tick_hz, (unsigned)line->carrier_hz, line->idle_level);
  if (listens) printf(" %u %u", line->idle_ticks, (unsigned)line->timeout_ms);
  for (uint16_t i = 0; i < line->tx_count; i++) printf(i ? " %u" : ": %u", line->tx[i]);
  printf("\n");
  return listens ? next_answer(pulses) : 0;
}
#endif

static void set_up(void) {
#if defined(PANIO_USE_PULSE) && PANIO_USE_PULSE
  mock.pulse.answer = answer;
#endif
#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
  static const panio_ble_scan_result_t found[] = {
      {.addr = {1, 2, 3, 4, 5, 6}, .addr_type = 1, .rssi = -70, .name = "th\xC3\xA9rmo"},
      {.addr = {9, 8, 7, 6, 5, 4}, .rssi = -90, .name = "cut\xC3"},
  };
  mock.central.found = found;
  mock.central.found_count = 2;
#ifdef VALUE
  static const uint8_t value[] = {VALUE};
  mock.central.value = value;
  mock.central.value_len = sizeof value;
#endif
#ifdef FAILURE
  mock.central.result = FAILURE;
#endif
#endif
}

static void print_central(void) {
#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
  const mock_ble_central_t *central = &mock.central;
  printf("central");
  for (uint8_t i = 0; i < sizeof central->addr; i++) printf(" %u", central->addr[i]);
  printf(" type %u timeout %u %s/%s response %d connected %d sent", central->addr_type,
         (unsigned)central->timeout_ms, central->service, central->characteristic,
         central->with_response, central->connected);
  for (uint16_t i = 0; i < central->tx.len; i++) printf(" %u", central->tx.bytes[i]);
  printf("\n");
#endif
}

static void print_audio(void) {
#if defined(PANIO_USE_AUDIO) && PANIO_USE_AUDIO
  static const char *const MODES[] = {
      [PANIO_AUDIO_I2S_RX] = "i2s_rx",
      [PANIO_AUDIO_I2S_TX] = "i2s_tx",
      [PANIO_AUDIO_PDM_RX] = "pdm_rx",
  };
  for (uint8_t slot = 0; slot < MOCK_AUDIO_SLOTS; slot++) {
    const mock_audio_t *audio = &mock.audio[slot];
    const panio_audio_cfg_t *cfg = &audio->cfg;
    if (cfg->channels == 0) continue;
    printf("audio%u %s %u Hz %u pins %u %u %u open %d played", slot, MODES[cfg->mode],
           (unsigned)cfg->sample_rate_hz, cfg->channels, cfg->clk_pin, cfg->ws_pin, cfg->data_pin,
           audio->open);
    for (uint16_t i = 0; i < audio->played.len; i += 2) {
      int16_t sample;
      memcpy(&sample, audio->played.bytes + i, sizeof sample);
      printf(" %d", sample);
    }
    printf("\n");
  }
#endif
}

int main(void) {
  mock_reset(0);
  set_up();
  panio_app_init();
  mock_run_for(panio_app_rt0(), RUN_MS);
#ifdef SHOW_HEAP
  CHECK(panio_heap_used() < panio_heap_peak());
  printf("heap %zu\n", panio_heap_used());
#endif
  print_central();
  print_audio();
  printf("%.*s", mock.log.len, (const char *)mock.log.bytes);
  return 0;
}
