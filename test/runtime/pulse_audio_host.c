#include "panio_pdm_cic.h"
#include "panio_pulse_proto.h"

#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define TAU 6.283185307179586
#define COUNT(array) (sizeof(array) / sizeof(array)[0])
#define US 1000000u

static uint32_t rng = 1;
static uint32_t next_random(void) {
  rng ^= rng << 13;
  rng ^= rng >> 17;
  return rng ^= rng << 5;
}

/* ---- PDM ---- */

enum { PCM_HZ = 16000, TONE_HZ = 1000, SETTLE = 4096, WINDOW = 1600, SAMPLES = SETTLE + WINDOW };
static uint8_t pdm[SAMPLES * 8];
static int16_t pcm[SAMPLES];

/* First-order sigma-delta modulator, bit 0 first. */
static void modulate(double amplitude, double offset) {
  double error = 0;
  memset(pdm, 0, sizeof pdm);
  for (size_t i = 0; i < sizeof pdm * 8; i++) {
    double x = offset + amplitude * sin(TAU * TONE_HZ * (double)i / (PCM_HZ * 64.0));
    double y = error + x >= 0 ? 1 : -1;
    error += x - y;
    if (y > 0) pdm[i / 8] |= (uint8_t)(1u << (i % 8));
  }
}

static void decimate(bool dc_block) {
  panio_pdm_cic_t cic;
  panio_pdm_cic_init(&cic, false, dc_block);
  assert(panio_pdm_cic_process(&cic, pdm, sizeof pdm, pcm, SAMPLES) == SAMPLES);
}

static double window_mean(void) {
  double sum = 0;
  for (size_t i = SETTLE; i < SAMPLES; i++) sum += pcm[i];
  return sum / WINDOW;
}

static double window_rms(void) {
  double mean = window_mean(), sum = 0;
  for (size_t i = SETTLE; i < SAMPLES; i++) sum += (pcm[i] - mean) * (pcm[i] - mean);
  return sqrt(sum / WINDOW);
}

static double tone_rms(unsigned hz) {
  double re = 0, im = 0;
  for (size_t i = 0; i < WINDOW; i++) {
    double phase = TAU * hz * (double)i / PCM_HZ;
    re += pcm[SETTLE + i] * cos(phase);
    im += pcm[SETTLE + i] * sin(phase);
  }
  return sqrt(2 * (re * re + im * im)) / WINDOW;
}

static void pdm_sine_keeps_frequency_and_level(void) {
  modulate(0.5, 0);
  decimate(false);
  double x = TAU / 2 * TONE_HZ / PCM_HZ;
  double droop = pow(sin(x) / (64 * sin(x / 64)), 3);
  double expected = 0.5 * 32768 * droop / sqrt(2), tone = tone_rms(TONE_HZ);
  assert(fabs(tone - expected) < expected * 0.002);
  assert(fabs(window_rms() - expected) < expected * 0.002);
  for (unsigned hz = 100; hz < PCM_HZ / 2; hz += 100)
    assert(hz == TONE_HZ || tone_rms(hz) < tone / 300);
}

static void pdm_dc_block_removes_only_the_bias(void) {
  modulate(0.5, 0.25);
  decimate(false);
  double rms = window_rms();
  assert(fabs(window_mean() - 8192) < 8);
  decimate(true);
  assert(fabs(window_mean()) < 1);
  assert(fabs(window_rms() - rms) < rms * 0.002);
}

/* The CIC as the FIR filter that it equals: three 64-bit moving sums over the whole history. */
static int32_t fir(const uint8_t *bytes, size_t end_bit, bool msb_first) {
  int64_t taps[190] = {0}, sum = 0;
  for (int a = 0; a < 64; a++)
    for (int b = 0; b < 64; b++)
      for (int c = 0; c < 64; c++) taps[a + b + c]++;
  for (size_t k = 0; k < COUNT(taps) && k < end_bit; k++) {
    size_t i = end_bit - 1 - k;
    unsigned shift = msb_first ? 7 - i % 8 : i % 8;
    sum += (bytes[i / 8] >> shift) & 1 ? taps[k] : -taps[k];
  }
  return (int32_t)sum;
}

static int16_t fir_to_pcm(double value) {
  double sample = floor(value / 8 + 0.5);
  if (sample > INT16_MAX) return INT16_MAX;
  return (int16_t)(sample < INT16_MIN ? INT16_MIN : sample);
}

static void filter(const uint8_t *bytes, size_t len, bool msb_first, bool dc_block, int16_t *out) {
  panio_pdm_cic_t cic;
  panio_pdm_cic_init(&cic, msb_first, dc_block);
  assert(panio_pdm_cic_process(&cic, bytes, len, out, len / 8) == len / 8);
}

/* The DC blocker rounds down, for negative values too. */
static void pdm_matches_the_fir_in_both_bit_orders(void) {
  static uint8_t noise[8 * 200];
  for (size_t i = 0; i < sizeof noise; i++) noise[i] = (uint8_t)(i < 800 ? 0xff : next_random());
  for (int msb_first = 0; msb_first < 2; msb_first++) {
    int16_t plain[200], blocked[200];
    double before = 0, y = 0;
    filter(noise, sizeof noise, msb_first, false, plain);
    filter(noise, sizeof noise, msb_first, true, blocked);
    for (size_t n = 0; n < 200; n++) {
      double x = fir(noise, 64 * (n + 1), msb_first);
      y += (x - before) * 256 - floor(y / 256);
      before = x;
      assert(plain[n] == fir_to_pcm(x) && blocked[n] == fir_to_pcm(floor(y / 256)));
    }
  }
}

static void pdm_chunks_match_one_buffer(void) {
  static int16_t chunked[SAMPLES];
  modulate(0.7, 0.1);
  decimate(true);
  for (unsigned max_chunk = 1; max_chunk <= 37; max_chunk += 12) {
    panio_pdm_cic_t cic;
    panio_pdm_cic_init(&cic, false, true);
    size_t written = 0;
    for (size_t at = 0, len; at < sizeof pdm; at += len) {
      len = 1 + next_random() % max_chunk;
      if (len > sizeof pdm - at) len = sizeof pdm - at;
      written += panio_pdm_cic_process(&cic, pdm + at, len, chunked + written, len / 8 + 1);
    }
    assert(written == SAMPLES && memcmp(chunked, pcm, sizeof pcm) == 0);
  }
}

static void pdm_full_output_drops_samples_and_keeps_the_phase(void) {
  int16_t some[8] = {0};
  modulate(0.5, 0);
  decimate(false);
  panio_pdm_cic_t cic;
  panio_pdm_cic_init(&cic, false, false);
  assert(panio_pdm_cic_process(&cic, pdm, 8 * 100 + 3, some, 2) == 2);
  assert(some[0] == pcm[0] && some[1] == pcm[1] && some[2] == 0);
  assert(panio_pdm_cic_process(&cic, NULL, 0, NULL, 0) == 0);
  assert(panio_pdm_cic_process(&cic, pdm + 803, 8 * 8 - 3, some, 8) == 8);
  assert(memcmp(some, pcm + 100, sizeof some) == 0);
}

static void pdm_discards_samples_without_an_output(void) {
  int16_t sample;
  modulate(0.5, 0);
  decimate(false);
  panio_pdm_cic_t cic;
  panio_pdm_cic_init(&cic, false, false);
  assert(panio_pdm_cic_process(&cic, pdm, 80, NULL, 0) == 0);
  assert(panio_pdm_cic_process(&cic, pdm + 80, 8, &sample, 1) == 1 && sample == pcm[10]);
}

static void pdm_full_scale_saturates(void) {
  static uint8_t level[8 * 4096];
  static int16_t out[4096];
  for (int dc_block = 0; dc_block < 2; dc_block++) {
    panio_pdm_cic_t cic;
    panio_pdm_cic_init(&cic, true, dc_block);
    for (int block = 0; block < 64; block++) {
      bool ones = block % 2 == 0;
      memset(level, ones ? 0xff : 0, sizeof level);
      assert(panio_pdm_cic_process(&cic, level, sizeof level, out, 4096) == 4096);
      int16_t rail = ones ? INT16_MAX : INT16_MIN;
      assert(out[3] == rail || (dc_block && block == 0 && out[3] > 32000));
      assert(out[4095] == (dc_block ? 0 : rail));
    }
  }
}

/* ---- Pulse helpers ---- */

/* Timing of a sender whose clock is off, in percent. Alternating stretches every other pulse. */
static void distort(panio_pulse_t *pulses, size_t count, int even_percent, int odd_percent) {
  for (size_t i = 0; i < count; i++) {
    int percent = 100 + (i % 2 ? odd_percent : even_percent);
    pulses[i] = PANIO_PULSE(PANIO_PULSE_LEVEL(pulses[i]),
                            (PANIO_PULSE_TICKS(pulses[i]) * percent + 50) / 100);
  }
}

static void invert(panio_pulse_t *pulses, size_t count) {
  for (size_t i = 0; i < count; i++) pulses[i] ^= 0x8000u;
}

static uint32_t total_ticks(const panio_pulse_t *pulses, size_t count) {
  uint32_t total = 0;
  for (size_t i = 0; i < count; i++) total += PANIO_PULSE_TICKS(pulses[i]);
  return total;
}

/* ---- DShot ---- */

static void dshot_checksums(void) {
  assert(panio_dshot_pack(1046, false, false) == 0x82c6);
  assert(panio_dshot_pack(1046, false, true) == 0x82c9);
  assert(panio_dshot_pack(0, false, false) == 0x0000);
  assert(panio_dshot_pack(0, false, true) == 0x000f);
  assert(panio_dshot_pack(48, false, false) == 0x0606);
  assert(panio_dshot_pack(2047, true, false) == 0xffff);
  assert(panio_dshot_pack(2047, true, true) == 0xfff0);
}

static void dshot_bit_timings(void) {
  static const struct {
    uint32_t tick_hz, rate_hz;
    uint16_t period, one, zero;
  } cases[] = {
      {80 * US, 150000, 533, 400, 200}, {80 * US, 300000, 267, 200, 100},
      {80 * US, 600000, 133, 100, 50},  {40 * US, 600000, 67, 50, 25},
      {150 * US, 600000, 250, 188, 94}, {125 * US, 300000, 417, 313, 156},
  };
  for (size_t c = 0; c < COUNT(cases); c++) {
    for (int bidir = 0; bidir < 2; bidir++) {
      uint16_t frame = panio_dshot_pack(1046, false, bidir);
      panio_pulse_t out[PANIO_DSHOT_PULSES];
      assert(panio_dshot_encode(frame, cases[c].tick_hz, cases[c].rate_hz, bidir, out, 32) == 32);
      for (size_t bit = 0; bit < 16; bit++) {
        uint16_t active = (frame >> (15 - bit)) & 1 ? cases[c].one : cases[c].zero;
        assert(out[2 * bit] == PANIO_PULSE(!bidir, active));
        assert(out[2 * bit + 1] == PANIO_PULSE(bidir, cases[c].period - active));
      }
    }
  }
}

static void dshot_rejects_what_it_cannot_send(void) {
  panio_pulse_t out[32] = {0};
  assert(panio_dshot_encode(0x82c6, 80 * US, 600000, false, out, 31) == 0);
  assert(panio_dshot_encode(0x82c6, 1 * US, 600000, false, out, 32) == 0);
  assert(panio_dshot_encode(0x82c6, 80 * US, 1000, false, out, 32) == 0);
  assert(panio_dshot_encode(0x82c6, 80 * US, 0, false, out, 32) == 0);
  assert(total_ticks(out, 32) == 0);
}

static uint32_t to_gcr(uint16_t value) {
  static const uint8_t codes[16] = {0x19, 0x1b, 0x12, 0x13, 0x1d, 0x15, 0x16, 0x17,
                                    0x1a, 0x09, 0x0a, 0x0b, 0x1e, 0x0d, 0x0e, 0x0f};
  uint32_t gcr = 0;
  for (int shift = 12; shift >= 0; shift -= 4) gcr = gcr << 5 | codes[(value >> shift) & 15];
  return gcr;
}

/* Starts at 0, a 1 toggles the line and a 0 keeps it. */
static uint32_t to_line(uint32_t gcr) {
  uint32_t line = 0, level = 0;
  for (int bit = 19; bit >= 0; bit--) line = line << 1 | (level ^= (gcr >> bit) & 1);
  return line;
}

static uint16_t with_checksum(uint16_t payload) {
  return (uint16_t)(payload << 4 | (~(payload ^ payload >> 4 ^ payload >> 8) & 15));
}

static size_t line_to_pulses(uint32_t line, uint32_t tick_hz, uint32_t rate_hz,
                             panio_pulse_t out[21]) {
  double bit_ticks = tick_hz / (rate_hz * 1.25);
  size_t count = 0;
  for (int bit = 0, start = 0; bit < 21; bit++) {
    unsigned level = (line >> (20 - bit)) & 1;
    if (bit < 20 && ((line >> (19 - bit)) & 1) == level) continue;
    out[count++] = PANIO_PULSE(level, lround((bit + 1) * bit_ticks) - lround(start * bit_ticks));
    start = bit + 1;
  }
  return count;
}

static const uint32_t DSHOT_RATES[] = {150000, 300000, 600000};

static void expect_telemetry(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz,
                             uint32_t rate_hz, uint16_t payload) {
  uint16_t frame = 0xdead;
  uint32_t period = 0xdeadbeef;
  assert(panio_dshot_decode_gcr(pulses, count, tick_hz, rate_hz, &frame, &period));
  assert(frame == payload);
  uint32_t mantissa = payload & 0x1ff, exponent = payload >> 9;
  bool has_period = payload != 0xfff && (exponent == 0 || mantissa >= 0x100);
  assert(period == (has_period ? mantissa << exponent : 0));
}

static bool is_telemetry(uint32_t line) {
  panio_pulse_t pulses[21];
  uint16_t frame = 0xdead;
  uint32_t period = 0xdeadbeef;
  size_t count = line_to_pulses(line, 80 * US, 600000, pulses);
  bool ok = panio_dshot_decode_gcr(pulses, count, 80 * US, 600000, &frame, &period);
  assert(ok || (frame == 0xdead && period == 0xdeadbeef));
  return ok;
}

static void telemetry_periods(void) {
  static const struct {
    uint16_t payload;
    uint32_t period_us;
  } cases[] = {{0xfff, 0},     {0xffe, 65280}, {0x001, 1},   {0x080, 128},
               {0x1ff, 511},   {0x300, 512},   {0x3ff, 1022}, {0xf01, 32896},
               {0x219, 0}, /* EDT: 25 C */
               {0xe01, 0} /* EDT: status */};
  assert(to_gcr(0x82c6) == 0xd4bd6 && to_line(0xaaaaa) == 0x0ccccc);
  for (size_t c = 0; c < COUNT(cases); c++) {
    panio_pulse_t pulses[21];
    uint32_t line = to_line(to_gcr(with_checksum(cases[c].payload)));
    size_t count = line_to_pulses(line, 80 * US, 300000, pulses);
    uint16_t frame;
    uint32_t period;
    assert(panio_dshot_decode_gcr(pulses, count, 80 * US, 300000, &frame, &period));
    assert(frame == cases[c].payload && period == cases[c].period_us);
    assert(panio_dshot_decode_gcr(pulses, count, 80 * US, 300000, NULL, NULL));
  }
}

static void telemetry_round_trips_every_payload_with_jitter(void) {
  static const int8_t jitter[][2] = {{0, 0}, {10, 10}, {-10, -10}, {10, -10}, {-10, 10}};
  static const uint32_t tick_rates[] = {10 * US, 40 * US, 80 * US, 150 * US};
  for (uint32_t payload = 0; payload <= 0xfff; payload++) {
    uint32_t line = to_line(to_gcr(with_checksum((uint16_t)payload)));
    for (size_t r = 0; r < COUNT(DSHOT_RATES); r++) {
      for (size_t j = 0; j < COUNT(jitter); j++) {
        uint32_t tick_hz = tick_rates[(payload + j) % COUNT(tick_rates)];
        panio_pulse_t pulses[21];
        size_t count = line_to_pulses(line, tick_hz, DSHOT_RATES[r], pulses);
        distort(pulses, count, jitter[j][0], jitter[j][1]);
        expect_telemetry(pulses, count, tick_hz, DSHOT_RATES[r], (uint16_t)payload);
      }
    }
  }
}

static void telemetry_accepts_the_idle_around_a_frame(void) {
  for (uint32_t payload = 0; payload <= 0xfff; payload++) {
    panio_pulse_t pulses[24] = {PANIO_PULSE(1, 2400)};
    uint32_t line = to_line(to_gcr(with_checksum((uint16_t)payload)));
    size_t end = 1 + line_to_pulses(line, 80 * US, 600000, pulses + 1);
    if (line & 1) end--;
    expect_telemetry(pulses, end, 80 * US, 600000, (uint16_t)payload);
    pulses[end] = PANIO_PULSE(1, 0x7fff);
    expect_telemetry(pulses, end + 1, 80 * US, 600000, (uint16_t)payload);
    pulses[end] = PANIO_PULSE(payload & 1, 0);
    expect_telemetry(pulses, end + 1, 80 * US, 600000, (uint16_t)payload);
  }
}

static void telemetry_rejects_bad_codes_and_checksums(void) {
  static const uint8_t bad_codes[] = {0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
                                      0x08, 0x0c, 0x10, 0x11, 0x14, 0x18, 0x1c, 0x1f};
  assert(is_telemetry(to_line(to_gcr(0x82c9))) && !is_telemetry(to_line(to_gcr(0x82c6))));
  for (uint32_t payload = 0; payload <= 0xfff; payload++)
    for (uint16_t flip = 1; flip < 16; flip++)
      assert(!is_telemetry(to_line(to_gcr(with_checksum((uint16_t)payload) ^ flip))));
  for (size_t c = 0; c < COUNT(bad_codes); c++)
    for (uint32_t payload = 0; payload <= 0xfff; payload += 7)
      for (int shift = 0; shift < 20; shift += 5) {
        uint32_t gcr = to_gcr(with_checksum((uint16_t)payload)) & ~(31u << shift);
        assert(!is_telemetry(to_line(gcr | (uint32_t)bad_codes[c] << shift)));
      }
}

static void telemetry_rejects_bad_lengths(void) {
  panio_pulse_t pulses[24];
  uint16_t frame;
  uint32_t period;
  size_t count = line_to_pulses(to_line(to_gcr(with_checksum(0x5a5))), 80 * US, 600000, pulses);
  for (size_t n = 0; n + 3 < count; n++)
    assert(!panio_dshot_decode_gcr(pulses, n, 80 * US, 600000, &frame, &period));
  if (!PANIO_PULSE_LEVEL(pulses[count - 1])) pulses[count++] = PANIO_PULSE(1, 107);
  pulses[count] = PANIO_PULSE(0, 107);
  assert(!panio_dshot_decode_gcr(pulses, count + 1, 80 * US, 600000, &frame, &period));
  assert(!panio_dshot_decode_gcr(pulses, count, 80 * US, 150000, &frame, &period));
  pulses[2] = PANIO_PULSE(0, 20);
  assert(!panio_dshot_decode_gcr(pulses, count, 80 * US, 600000, &frame, &period));
}

static bool is_gcr_reply(const panio_pulse_t *pulses, size_t count) {
  return panio_dshot_decode_gcr(pulses, count, 80 * US, 600000, NULL, NULL);
}

static void telemetry_rejects_an_inverted_frame_after_a_glitch(void) {
  for (uint32_t payload = 0; payload <= 0xfff; payload++) {
    panio_pulse_t pulses[24] = {PANIO_PULSE(1, 2400), PANIO_PULSE(0, 20)};
    uint32_t line = to_line(to_gcr(with_checksum((uint16_t)payload)));
    size_t count = 2 + line_to_pulses(line ^ 0x1fffff, 80 * US, 600000, pulses + 2);
    assert(!is_gcr_reply(pulses, count) && !is_gcr_reply(pulses + 1, count - 1));
    pulses[1] = PANIO_PULSE(0, 0);
    assert(!is_gcr_reply(pulses, count));
  }
}

static void telemetry_rejects_a_glitch_inside_a_frame(void) {
  for (uint32_t payload = 0; payload <= 0xfff; payload++) {
    panio_pulse_t pulses[24];
    uint32_t line = to_line(to_gcr(with_checksum((uint16_t)payload)));
    size_t count = 1 + line_to_pulses(line, 80 * US, 600000, pulses + 1);
    pulses[0] = pulses[1];
    pulses[1] = PANIO_PULSE(1, 20);
    assert(!is_gcr_reply(pulses, count));
    pulses[1] = PANIO_PULSE(1, 0);
    assert(!is_gcr_reply(pulses, count));
  }
}

static void telemetry_rejects_pulses_after_the_idle(void) {
  for (uint32_t payload = 0; payload <= 0xfff; payload++) {
    panio_pulse_t pulses[24];
    uint32_t line = to_line(to_gcr(with_checksum((uint16_t)payload)));
    size_t end = line_to_pulses(line, 80 * US, 600000, pulses);
    if (line & 1) end--;
    pulses[end] = PANIO_PULSE(1, 2400);
    pulses[end + 1] = PANIO_PULSE(0, 0);
    pulses[end + 2] = PANIO_PULSE(1, 0);
    assert(is_gcr_reply(pulses, end + 2) && !is_gcr_reply(pulses, end + 3));
    pulses[end + 1] = PANIO_PULSE(0, 107);
    assert(!is_gcr_reply(pulses, end + 2));
    pulses[end + 1] = PANIO_PULSE(0, 20);
    assert(!is_gcr_reply(pulses, end + 2));
  }
}

/* ---- NEC ---- */

static void nec_frames_follow_the_protocol(void) {
  panio_pulse_t p[PANIO_IR_NEC_PULSES];
  assert(panio_ir_nec_encode(0x01, 0x80, false, p, COUNT(p)) == 67);
  assert(p[0] == PANIO_PULSE(1, 9000) && p[1] == PANIO_PULSE(0, 4500));
  assert(p[3] == PANIO_PULSE(0, 1687) && p[5] == PANIO_PULSE(0, 562));
  uint32_t data = 0;
  for (size_t i = 0; i < 32; i++) {
    assert(p[2 + 2 * i] == PANIO_PULSE(1, 562));
    data |= (uint32_t)(p[3 + 2 * i] == PANIO_PULSE(0, 1687)) << i;
  }
  assert(data == 0x7f80fe01 && p[66] == PANIO_PULSE(1, 562));
  assert(total_ticks(p, 67) == 9000 + 4500 + 16 * (562 + 562) + 16 * (562 + 1687) + 562);
  assert(panio_ir_nec_encode_repeat(p, COUNT(p)) == 3);
  assert(p[0] == PANIO_PULSE(1, 9000) && p[1] == PANIO_PULSE(0, 2250));
  assert(p[2] == PANIO_PULSE(1, 562));
  p[0] = 0;
  assert(panio_ir_nec_encode(1, 2, true, p, 66) == 0 && panio_ir_nec_encode_repeat(p, 2) == 0);
  assert(p[0] == 0);
}

static bool nec_equals(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz,
                       panio_ir_nec_t want) {
  panio_ir_nec_t got = {0xdead, 0xad, true, true};
  return panio_ir_nec_decode(pulses, count, tick_hz, &got) && got.address == want.address &&
         got.command == want.command && got.extended == want.extended && got.repeat == want.repeat;
}

static void nec_round_trips_with_jitter(void) {
  static const int8_t jitter[][2] = {{0, 0}, {20, 20}, {-20, -20}, {20, -20}, {-20, 20}};
  panio_ir_nec_t repeat = {.repeat = true};
  for (size_t j = 0; j < COUNT(jitter); j++) {
    for (int active_low = 0; active_low < 2; active_low++) {
      panio_pulse_t p[PANIO_IR_NEC_PULSES + 1];
      for (uint32_t i = 0; i < 0x10000; i += 13) {
        bool extended = i % 2 == 0 && ((i ^ i >> 8) & 0xff) != 0xff;
        panio_ir_nec_t key = {(uint16_t)(extended ? i : i & 0xff), (uint8_t)(i >> 4), extended, 0};
        size_t count = panio_ir_nec_encode(key.address, key.command, extended, p, 67);
        distort(p, count, jitter[j][0], jitter[j][1]);
        p[count] = PANIO_PULSE(0, i % 3 ? 0x7fff : 0);
        if (active_low) invert(p, count + 1);
        assert(nec_equals(p, count + i % 2, US, key));
      }
      size_t count = panio_ir_nec_encode_repeat(p, 67);
      distort(p, count, jitter[j][0], jitter[j][1]);
      if (active_low) invert(p, count);
      assert(nec_equals(p, count, US, repeat));
    }
  }
}

static void nec_reads_other_tick_rates(void) {
  panio_pulse_t p[PANIO_IR_NEC_PULSES];
  size_t count = panio_ir_nec_encode(0xbeef, 0x42, true, p, COUNT(p));
  panio_ir_nec_t key = {.address = 0xbeef, .command = 0x42, .extended = true};
  assert(!nec_equals(p, count, 2 * US, key));
  distort(p, count, 100, 100);
  assert(nec_equals(p, count, 2 * US, key));
}

static void nec_rejects_damaged_frames(void) {
  panio_pulse_t p[80] = {0};
  panio_ir_nec_t out = {.address = 0xdead};
  size_t count = panio_ir_nec_encode(0x04, 0x08, false, p, COUNT(p));
  for (size_t n = 0; n < COUNT(p); n++)
    assert(panio_ir_nec_decode(p, n, US, &out) == (n == count || n == count + 1));
  out.address = 0xdead;
  for (size_t bit = 16; bit < 32; bit++) {
    panio_pulse_t good = p[3 + 2 * bit];
    p[3 + 2 * bit] = PANIO_PULSE(0, PANIO_PULSE_TICKS(good) == 562 ? 1687 : 562);
    assert(!panio_ir_nec_decode(p, count, US, &out));
    p[3 + 2 * bit] = good;
  }
  for (size_t i = 0; i < count; i++) {
    panio_pulse_t good = p[i];
    p[i] = good ^ 0x8000u;
    assert(!panio_ir_nec_decode(p, count, US, &out));
    p[i] = PANIO_PULSE(PANIO_PULSE_LEVEL(good), PANIO_PULSE_TICKS(good) * 7 / 5);
    assert(!panio_ir_nec_decode(p, count, US, &out));
    p[i] = good;
  }
  assert(out.address == 0xdead);
}

static void nec_accepts_only_idle_after_a_frame(void) {
  for (int repeat = 0; repeat < 2; repeat++) {
    for (int active_low = 0; active_low < 2; active_low++) {
      panio_pulse_t p[PANIO_IR_NEC_PULSES + 1];
      size_t count = repeat ? panio_ir_nec_encode_repeat(p, 67)
                            : panio_ir_nec_encode(0x04, 0x08, false, p, 67);
      if (active_low) invert(p, count);
      panio_ir_nec_t out;
      p[count] = PANIO_PULSE(active_low, 40);
      assert(panio_ir_nec_decode(p, count + 1, US, &out) && out.repeat == repeat);
      p[count] = PANIO_PULSE(!active_low, 0);
      assert(panio_ir_nec_decode(p, count + 1, US, &out) && out.repeat == repeat);
      p[count] = PANIO_PULSE(!active_low, 562);
      assert(!panio_ir_nec_decode(p, count + 1, US, &out));
    }
  }
}

/* ---- 1-Wire and DHT11 ---- */

bool panio_ds18b20_presence(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz);
bool panio_ds18b20_read_bit(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz);

static void ds18b20_slow_release(void) {
  panio_pulse_t p[] = {14, PANIO_PULSE(1, 24), 120, PANIO_PULSE(1, 480)};
  assert(panio_ds18b20_presence(p, COUNT(p), US));
  panio_pulse_t split[] = {28, PANIO_PULSE(1, 10), PANIO_PULSE(1, 38), 240, 0};
  assert(panio_ds18b20_presence(split, COUNT(split), 2 * US));
  assert(!panio_ds18b20_presence(p, 2, US));
  assert(panio_ds18b20_read_bit(p, 2, US));
  p[0] = 4;
  p[2] = 45;
  assert(!panio_ds18b20_read_bit(p, COUNT(p), US));
  assert(!panio_ds18b20_read_bit(p + 2, 2, US));
  p[0] = 15;
  p[2] = 120;
  assert(!panio_ds18b20_presence(p, COUNT(p), US));
}

static void onewire_crc8_vectors(void) {
  static const uint8_t rom[] = {0x02, 0x1c, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xa2};
  assert(panio_onewire_crc8(rom, 7) == 0xa2);
  assert(panio_onewire_crc8(rom, 8) == 0);
  assert(panio_onewire_crc8(NULL, 0) == 0);
}

static bool read_ds18b20(uint16_t raw, uint8_t config, uint8_t crc_flip, int32_t *out) {
  uint8_t s[9] = {(uint8_t)raw, (uint8_t)(raw >> 8), 0x4b, 0x46, config, 0xff, 0x0c, 0x10, 0};
  s[8] = panio_onewire_crc8(s, 8) ^ crc_flip;
  return panio_ds18b20_parse_scratchpad(s, out);
}

static void ds18b20_temperatures(void) {
  static const struct {
    uint16_t raw;
    uint8_t config;
    int32_t millicelsius;
  } cases[] = {
      {0x07d0, 0x7f, 125000}, {0x0550, 0x7f, 85000},   {0x0191, 0x7f, 25062},
      {0x00a2, 0x7f, 10125},  {0x0008, 0x7f, 500},     {0x0000, 0x7f, 0},
      {0xfff8, 0x7f, -500},   {0xff5e, 0x7f, -10125},  {0xfe6f, 0x7f, -25062},
      {0xfc90, 0x7f, -55000}, {0x0197, 0x1f, 25000},   {0x0197, 0x3f, 25250},
      {0x0197, 0x5f, 25375},  {0xffff, 0x1f, -500},
  };
  for (size_t c = 0; c < COUNT(cases); c++) {
    int32_t got = 1;
    assert(read_ds18b20(cases[c].raw, cases[c].config, 0, &got) && got == cases[c].millicelsius);
  }
}

static void ds18b20_rejects_bad_scratchpads(void) {
  static const uint8_t stuck_low[9] = {0};
  uint8_t floating[9];
  memset(floating, 0xff, sizeof floating);
  int32_t out = 1234;
  for (unsigned bit = 0; bit < 8; bit++)
    assert(!read_ds18b20(0x0191, 0x7f, (uint8_t)(1u << bit), &out));
  assert(!panio_ds18b20_parse_scratchpad(stuck_low, &out));
  assert(!panio_ds18b20_parse_scratchpad(floating, &out));
  assert(out == 1234);
}

typedef struct {
  uint16_t low, zero, one;
} dht_timing_t;

static const dht_timing_t DHT_TYPICAL = {54, 27, 70};

static size_t dht_pulses(const uint8_t bytes[5], dht_timing_t t, panio_pulse_t *out) {
  for (size_t bit = 0; bit < 40; bit++) {
    *out++ = PANIO_PULSE(0, t.low);
    *out++ = PANIO_PULSE(1, (bytes[bit / 8] >> (7 - bit % 8)) & 1 ? t.one : t.zero);
  }
  return 80;
}

static bool dht_reads(const panio_pulse_t *pulses, size_t count, uint16_t humidity,
                      int16_t temperature) {
  panio_dht11_t out;
  bool ok = panio_dht11_decode(pulses, count, US, &out);
  assert(!ok || (out.humidity_tenths == humidity && out.temperature_tenths == temperature));
  return ok;
}

static const uint8_t DHT_WARM[5] = {0x35, 0x00, 0x18, 0x04, 0x51};

static void dht11_slow_release(void) {
  panio_pulse_t p[86] = {14, PANIO_PULSE(1, 25), 83, PANIO_PULSE(1, 87)};
  size_t count = 4 + dht_pulses(DHT_WARM, DHT_TYPICAL, p + 4);
  p[count++] = 50;
  p[count++] = PANIO_PULSE(1, 0);
  assert(dht_reads(p, count, 530, 244));
  p[0] = 15;
  assert(!dht_reads(p, count, 530, 244));
  p[2] = 9;
  assert(dht_reads(p + 2, count - 2, 530, 244));
}

static void dht11_reads_the_datasheet_frames(void) {
  static const uint8_t frost[5] = {0x0b, 0x03, 0x0a, 0x81, 0x99};
  static const dht_timing_t timings[] = {
      {54, 27, 70}, {48, 23, 68}, {58, 28, 74}, {60, 31, 77}, {45, 21, 61}};
  for (size_t t = 0; t < COUNT(timings); t++) {
    panio_pulse_t p[80];
    assert(dht_reads(p, dht_pulses(DHT_WARM, timings[t], p), 530, 244));
    assert(dht_reads(p, dht_pulses(frost, timings[t], p), 113, -101));
  }
}

static void dht11_accepts_the_response_and_idle(void) {
  panio_pulse_t p[86] = {PANIO_PULSE(1, 13), PANIO_PULSE(0, 83), PANIO_PULSE(1, 87)};
  size_t count = 3 + dht_pulses(DHT_WARM, DHT_TYPICAL, p + 3);
  p[count] = PANIO_PULSE(0, 54);
  p[count + 1] = PANIO_PULSE(1, 0);
  for (size_t start = 0; start < 4; start++)
    for (size_t extra = 0; extra < 3; extra++)
      assert(dht_reads(p + start, count + extra - start, 530, 244));
}

static void dht11_rejects_damaged_frames(void) {
  static const uint8_t bad_sum[5] = {0x35, 0x00, 0x18, 0x04, 0x49};
  panio_pulse_t p[84] = {0};
  assert(!dht_reads(p, dht_pulses(bad_sum, DHT_TYPICAL, p), 530, 244));
  size_t count = dht_pulses(DHT_WARM, DHT_TYPICAL, p);
  for (size_t n = 0; n < count; n++) assert(!dht_reads(p, n, 530, 244));
  assert(!dht_reads(p, count + 3, 530, 244));
  p[41] = PANIO_PULSE(1, 140);
  assert(!dht_reads(p, count, 530, 244));
}

static void dht11_accepts_only_the_end_low_and_idle(void) {
  static const struct {
    size_t extra;
    panio_pulse_t end[2];
    bool ok;
  } cases[] = {
      {1, {PANIO_PULSE(0, 54)}, true},
      {1, {PANIO_PULSE(0, 0)}, true},
      {1, {PANIO_PULSE(1, 0)}, true},
      {2, {PANIO_PULSE(0, 54), PANIO_PULSE(1, 5000)}, true},
      {2, {PANIO_PULSE(0, 54), PANIO_PULSE(0, 0)}, true},
      {1, {PANIO_PULSE(1, 54)}, false},
      {1, {PANIO_PULSE(0, 14)}, false},
      {1, {PANIO_PULSE(0, 69)}, false},
      {2, {PANIO_PULSE(0, 54), PANIO_PULSE(0, 54)}, false},
      {2, {PANIO_PULSE(0, 0), PANIO_PULSE(1, 5000)}, false},
      {2, {PANIO_PULSE(1, 54), PANIO_PULSE(1, 5000)}, false},
  };
  for (size_t c = 0; c < COUNT(cases); c++) {
    panio_pulse_t p[82];
    size_t count = dht_pulses(DHT_WARM, DHT_TYPICAL, p);
    memcpy(p + count, cases[c].end, sizeof cases[c].end);
    assert(dht_reads(p, count + cases[c].extra, 530, 244) == cases[c].ok);
  }
}

/* ---- 433 MHz OOK ---- */

enum { EV_SHORT = 350, EV_LONG = 1050, EV_SYNC = 10850, EV_BITS = 24 };
static const uint32_t EV_CODE = 0xa5c3f1;

static bool ook_reads(const panio_pulse_t *pulses, size_t count, uint8_t bits, uint32_t code) {
  uint32_t got = ~code;
  bool ok = panio_ook_decode(pulses, count, US, EV_SHORT, EV_LONG, bits, &got);
  assert(got == (ok ? code : ~code));
  return ok;
}

static void ook_pulses_follow_ev1527(void) {
  panio_pulse_t p[6];
  assert(panio_ook_encode(0xfe, 2, EV_SHORT, EV_LONG, EV_SYNC, p, 6) == 6);
  static const panio_pulse_t want[6] = {
      PANIO_PULSE(1, EV_LONG),  PANIO_PULSE(0, EV_SHORT), PANIO_PULSE(1, EV_SHORT),
      PANIO_PULSE(0, EV_LONG),  PANIO_PULSE(1, EV_SHORT), PANIO_PULSE(0, EV_SYNC)};
  assert(memcmp(p, want, sizeof want) == 0);
  p[4] = 0;
  assert(panio_ook_encode(2, 2, EV_SHORT, EV_LONG, 0, p, 4) == 4);
  assert(memcmp(p, want, 4 * sizeof *want) == 0 && p[4] == 0);
}

static void ook_round_trips_with_jitter(void) {
  static const int8_t jitter[][2] = {{0, 0}, {25, 25}, {-25, -25}, {25, -25}, {-25, 25}};
  for (size_t j = 0; j < COUNT(jitter); j++) {
    for (uint8_t bits = 1; bits <= 32; bits++) {
      uint32_t code = next_random() >> (32 - bits);
      panio_pulse_t stream[68], *p = stream + 2;
      size_t count = panio_ook_encode(code, bits, EV_SHORT, EV_LONG, EV_SYNC, p, 66);
      assert(count == 2u * bits + 2);
      memcpy(stream, p + count - 2, 2 * sizeof *p);
      distort(stream, count + 2, jitter[j][0], jitter[j][1]);
      assert(ook_reads(p, count, bits, code));
      assert(ook_reads(p, count - 1, bits, code));
      assert(ook_reads(p, count - 2, bits, code));
      assert(ook_reads(stream, count, bits, code));
      assert(ook_reads(stream, count + 2, bits, code));
    }
  }
}

static void ook_single_frames_run_into_idle(void) {
  static const uint16_t idle_ticks[] = {EV_SYNC, 0x7fff, 0};
  for (uint8_t bits = 1; bits <= 4; bits++) {
    for (uint32_t code = 0; code < 1u << bits; code++) {
      panio_pulse_t p[10];
      size_t count = panio_ook_encode(code, bits, EV_SHORT, EV_LONG, EV_SYNC, p, COUNT(p));
      for (uint8_t expected = 1; expected <= 6; expected++) {
        assert(ook_reads(p, count - 1, expected, code) == (expected == bits));
        for (size_t i = 0; i < COUNT(idle_ticks); i++) {
          p[count - 1] = PANIO_PULSE(0, idle_ticks[i]);
          assert(ook_reads(p, count, expected, code) == (expected == bits));
        }
      }
    }
  }
}

/* Without a sync, short high + idle could be a final 0 or the sync of a shorter frame. */
static void ook_only_a_final_one_runs_into_idle_without_a_sync(void) {
  static const uint16_t idle_ticks[] = {EV_SYNC, 0x7fff, 0};
  panio_pulse_t p[50] = {PANIO_PULSE(1, EV_SHORT), PANIO_PULSE(0, EV_SYNC)};
  for (size_t i = 0; i < COUNT(idle_ticks); i++) {
    assert(panio_ook_encode(EV_CODE, 24, EV_SHORT, EV_LONG, 0, p + 2, 48) == 48);
    p[49] = PANIO_PULSE(0, idle_ticks[i]);
    for (uint8_t bits = 23; bits <= 25; bits++) {
      assert(ook_reads(p + 2, 48, bits, EV_CODE) == (bits == 24));
      assert(ook_reads(p, 50, bits, EV_CODE) == (bits == 24));
    }
    assert(panio_ook_encode(EV_CODE - 1, 24, EV_SHORT, EV_LONG, 0, p + 2, 48) == 48);
    p[49] = PANIO_PULSE(0, idle_ticks[i]);
    assert(!ook_reads(p + 2, 48, 24, EV_CODE - 1) && !ook_reads(p, 50, 24, EV_CODE - 1));
  }
}

static void ook_rejects_gaps_inside_a_frame(void) {
  panio_pulse_t p[54] = {PANIO_PULSE(1, EV_SHORT), PANIO_PULSE(0, 0)};
  assert(panio_ook_encode(EV_CODE, 24, EV_SHORT, EV_LONG, EV_SYNC, p + 2, 50) == 50);
  assert(!ook_reads(p, 50, 24, EV_CODE) && !ook_reads(p, 52, 24, EV_CODE));
  p[1] = PANIO_PULSE(0, EV_SYNC);
  assert(ook_reads(p, 50, 24, EV_CODE) && ook_reads(p, 52, 24, EV_CODE));
  panio_pulse_t low = p[49];
  p[49] = PANIO_PULSE(0, EV_SYNC);
  assert(ook_reads(p, 50, 24, EV_CODE) && !ook_reads(p, 52, 24, EV_CODE));
  p[49] = low;
  p[3] = PANIO_PULSE(0, 0);
  assert(!ook_reads(p, 52, 24, EV_CODE));
  p[3] = PANIO_PULSE(0, EV_SYNC);
  assert(!ook_reads(p, 52, 24, EV_CODE));
}

static void ook_rejects_other_frames(void) {
  panio_pulse_t p[100], *sync = p + 2 * EV_BITS;
  size_t count = panio_ook_encode(EV_CODE, EV_BITS, EV_SHORT, EV_LONG, EV_SYNC, p, COUNT(p));
  assert(panio_ook_encode(EV_CODE, EV_BITS, EV_SHORT, EV_LONG, EV_SYNC, p + count, 50) == 50);
  for (size_t n = 0; n <= 2 * count; n++)
    assert(ook_reads(p, n, EV_BITS, EV_CODE) == (n >= count - 2 && n <= count));
  for (unsigned bits = 0; bits <= 40; bits++)
    for (size_t extra = 0; extra < 3; extra++) {
      assert(ook_reads(p, count - extra, (uint8_t)bits, EV_CODE) == (bits == EV_BITS));
      assert(ook_reads(sync, count + extra, (uint8_t)bits, EV_CODE) == (bits == EV_BITS));
    }
  p[7] = p[6] ^ 0x8000u;
  assert(!ook_reads(p, count, EV_BITS, EV_CODE));
  assert(panio_ook_encode(EV_CODE, 17, EV_SHORT, EV_LONG, 0, p, 34) == 34);
  assert(panio_ook_encode(EV_CODE, 16, EV_SHORT, EV_LONG, 0, p + 34, 32) == 32);
  assert(!ook_reads(p, 66, 33, EV_CODE));
}

static void ook_rejects_unusable_timings(void) {
  enum { SHORTEST_SYNC = EV_LONG + EV_LONG / 2 + 1 };
  panio_pulse_t p[80] = {0};
  uint32_t code;
  assert(panio_ook_encode(1, 0, EV_SHORT, EV_LONG, 0, p, 80) == 0);
  assert(panio_ook_encode(1, 33, EV_SHORT, EV_LONG, 0, p, 80) == 0);
  assert(panio_ook_encode(1, 24, EV_SHORT, EV_LONG, EV_SYNC, p, 49) == 0);
  assert(panio_ook_encode(1, 24, EV_LONG, EV_SHORT, 0, p, 80) == 0);
  assert(panio_ook_encode(1, 24, 0, EV_LONG, 0, p, 80) == 0);
  assert(panio_ook_encode(1, 24, EV_SHORT, 0x8000, 0, p, 80) == 0);
  assert(panio_ook_encode(1, 24, EV_SHORT, EV_LONG, 0x8000, p, 80) == 0);
  assert(panio_ook_encode(1, 24, EV_SHORT, EV_LONG, 1, p, 80) == 0);
  assert(panio_ook_encode(1, 24, EV_SHORT, EV_LONG, SHORTEST_SYNC - 1, p, 80) == 0);
  assert(panio_ook_encode(1, 24, EV_SHORT, 0x7fff, 0x7fff, p, 80) == 0);
  assert(total_ticks(p, COUNT(p)) == 0);
  size_t count = panio_ook_encode(EV_CODE, 24, EV_SHORT, EV_LONG, SHORTEST_SYNC, p, 80);
  assert(count == 50 && ook_reads(p, count, 24, EV_CODE));
  assert(!panio_ook_decode(p, count, US, 0, EV_LONG, 24, &code));
  assert(!panio_ook_decode(p, count, US, EV_LONG, EV_LONG, 24, &code));
}

/* ---- Hostile input ---- */

static size_t random_frame(panio_pulse_t *p) {
  uint32_t kind = next_random() % 4;
  if (kind == 0) return panio_ir_nec_encode((uint16_t)rng, (uint8_t)rng, rng & 1, p, 90);
  if (kind == 1) return panio_ook_encode(rng, 24, EV_SHORT, EV_LONG, EV_SYNC, p, 90);
  if (kind == 2) return dht_pulses(DHT_WARM, DHT_TYPICAL, p);
  return line_to_pulses(to_line(to_gcr(with_checksum(rng & 0xfff))), US, 150000, p);
}

static void null_arguments_fail(void) {
  static const uint8_t bytes[9] = {0x50, 0x05, 0x4b, 0x46, 0x7f, 0xff, 0x0c, 0x10, 0x1c};
  panio_pulse_t p[80];
  panio_pdm_cic_t cic;
  panio_ir_nec_t nec;
  panio_dht11_t dht;
  int16_t samples[2];
  int32_t temperature;
  uint32_t code;
  panio_pdm_cic_init(NULL, false, false);
  panio_pdm_cic_init(&cic, false, false);
  assert(panio_pdm_cic_process(NULL, bytes, 8, samples, 2) == 0);
  assert(panio_pdm_cic_process(&cic, NULL, 8, samples, 2) == 0);
  assert(panio_pdm_cic_process(&cic, bytes, 8, NULL, 2) == 0);
  assert(panio_dshot_encode(0x82c6, 80 * US, 600000, false, NULL, 32) == 0);
  assert(!panio_dshot_decode_gcr(NULL, 21, 80 * US, 600000, NULL, NULL));
  assert(panio_ir_nec_encode(1, 2, false, NULL, 67) == 0);
  assert(panio_ir_nec_encode_repeat(NULL, 3) == 0);
  assert(!panio_ir_nec_decode(NULL, 67, US, &nec));
  size_t count = panio_ir_nec_encode(1, 2, false, p, 67);
  assert(!panio_ir_nec_decode(p, count, US, NULL));
  assert(panio_onewire_crc8(NULL, 8) == 0);
  assert(!panio_dht11_decode(NULL, 80, US, &dht));
  count = dht_pulses(DHT_WARM, DHT_TYPICAL, p);
  assert(!panio_dht11_decode(p, count, US, NULL));
  assert(!panio_ds18b20_parse_scratchpad(NULL, &temperature));
  assert(panio_ds18b20_parse_scratchpad(bytes, &temperature));
  assert(!panio_ds18b20_parse_scratchpad(bytes, NULL));
  assert(panio_ook_encode(1, 24, EV_SHORT, EV_LONG, 0, NULL, 48) == 0);
  assert(!panio_ook_decode(NULL, 48, US, EV_SHORT, EV_LONG, 24, &code));
  count = panio_ook_encode(1, 24, EV_SHORT, EV_LONG, 0, p, 48);
  assert(!panio_ook_decode(p, count, US, EV_SHORT, EV_LONG, 24, NULL));
}

static void decoders_survive_noise(void) {
  static const uint32_t tick_rates[] = {0, 1, US, 80 * US, UINT32_MAX};
  for (int round = 0; round < 100000; round++) {
    panio_pulse_t frame[90] = {0};
    size_t count = random_frame(frame);
    for (uint32_t edits = next_random() % 4; edits > 0; edits--)
      frame[next_random() % count] = (panio_pulse_t)next_random();
    count = next_random() % (count + 3);
    panio_pulse_t *exact = malloc(count * sizeof *exact + 1);
    assert(exact != NULL);
    memcpy(exact, frame, count * sizeof *exact);
    uint32_t tick_hz = tick_rates[round % 5], rate_hz = tick_rates[next_random() % 5], wide;
    uint16_t narrow;
    panio_ir_nec_t nec;
    panio_dht11_t dht;
    panio_dshot_decode_gcr(exact, count, tick_hz, rate_hz, &narrow, &wide);
    panio_dshot_decode_gcr(exact, count, US, 150000, &narrow, &wide);
    panio_ir_nec_decode(exact, count, tick_hz, &nec);
    panio_dht11_decode(exact, count, tick_hz, &dht);
    panio_ook_decode(exact, count, tick_hz, EV_SHORT, EV_LONG, EV_BITS, &wide);
    panio_ook_decode(exact, count, tick_hz, (uint16_t)rng, (uint16_t)(rng >> 16), 32, &wide);
    free(exact);
  }
}

#define RUN(name) (name(), puts("ok " #name))

int main(void) {
  RUN(pdm_sine_keeps_frequency_and_level);
  RUN(pdm_dc_block_removes_only_the_bias);
  RUN(pdm_matches_the_fir_in_both_bit_orders);
  RUN(pdm_chunks_match_one_buffer);
  RUN(pdm_full_output_drops_samples_and_keeps_the_phase);
  RUN(pdm_discards_samples_without_an_output);
  RUN(pdm_full_scale_saturates);
  RUN(dshot_checksums);
  RUN(dshot_bit_timings);
  RUN(dshot_rejects_what_it_cannot_send);
  RUN(telemetry_periods);
  RUN(telemetry_round_trips_every_payload_with_jitter);
  RUN(telemetry_accepts_the_idle_around_a_frame);
  RUN(telemetry_rejects_bad_codes_and_checksums);
  RUN(telemetry_rejects_bad_lengths);
  RUN(telemetry_rejects_an_inverted_frame_after_a_glitch);
  RUN(telemetry_rejects_a_glitch_inside_a_frame);
  RUN(telemetry_rejects_pulses_after_the_idle);
  RUN(nec_frames_follow_the_protocol);
  RUN(nec_round_trips_with_jitter);
  RUN(nec_reads_other_tick_rates);
  RUN(nec_rejects_damaged_frames);
  RUN(nec_accepts_only_idle_after_a_frame);
  RUN(onewire_crc8_vectors);
  RUN(ds18b20_temperatures);
  RUN(ds18b20_rejects_bad_scratchpads);
  RUN(ds18b20_slow_release);
  RUN(dht11_slow_release);
  RUN(dht11_reads_the_datasheet_frames);
  RUN(dht11_accepts_the_response_and_idle);
  RUN(dht11_rejects_damaged_frames);
  RUN(dht11_accepts_only_the_end_low_and_idle);
  RUN(ook_pulses_follow_ev1527);
  RUN(ook_round_trips_with_jitter);
  RUN(ook_single_frames_run_into_idle);
  RUN(ook_only_a_final_one_runs_into_idle_without_a_sync);
  RUN(ook_rejects_gaps_inside_a_frame);
  RUN(ook_rejects_other_frames);
  RUN(ook_rejects_unusable_timings);
  RUN(null_arguments_fail);
  RUN(decoders_survive_noise);
  printf("sizeof(panio_pdm_cic_t)=%zu\nPASS pulse_audio\n", sizeof(panio_pdm_cic_t));
  return 0;
}
