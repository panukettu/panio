#include "panio_pulse_proto.h"

#define MAX_TICKS 0x7FFFu

/* Rounds to nearest, saturates, and returns 0 for a rate of 0. */
static uint32_t div_round(uint64_t numerator, uint64_t denominator) {
  if (denominator == 0) return 0;
  uint64_t quotient = (numerator + denominator / 2) / denominator;
  return quotient > UINT32_MAX ? UINT32_MAX : (uint32_t)quotient;
}

static uint32_t pulse_us(panio_pulse_t pulse, uint32_t tick_hz) {
  return div_round((uint64_t)PANIO_PULSE_TICKS(pulse) * 1000000u, tick_hz);
}

/* DShot */

uint16_t panio_dshot_pack(uint16_t throttle, bool telemetry, bool bidirectional) {
  uint32_t value = (throttle & 0x7FFu) << 1 | (telemetry ? 1u : 0u);
  uint32_t checksum = value ^ value >> 4 ^ value >> 8;
  if (bidirectional) checksum = ~checksum;
  return (uint16_t)(value << 4 | (checksum & 0xFu));
}

size_t panio_dshot_encode(uint16_t frame, uint32_t tick_hz, uint32_t rate_hz, bool bidirectional,
                          panio_pulse_t *out, size_t cap) {
  uint64_t scaled = (uint64_t)tick_hz * 3;
  uint32_t period = div_round(tick_hz, rate_hz);
  uint32_t zero = div_round(scaled, (uint64_t)rate_hz * 8);
  uint32_t one = div_round(scaled, (uint64_t)rate_hz * 4);
  if (cap < PANIO_DSHOT_PULSES || period > MAX_TICKS) return 0;
  if (zero == 0 || zero >= one || one >= period) return 0;
  for (unsigned mask = 0x8000u; mask != 0; mask >>= 1) {
    uint32_t active = frame & mask ? one : zero;
    *out++ = PANIO_PULSE(!bidirectional, active);
    *out++ = PANIO_PULSE(bidirectional, period - active);
  }
  return PANIO_DSHOT_PULSES;
}

#define GCR_LINE_BITS 21u
#define BAD 0xFFu

static const uint8_t GCR_NIBBLES[32] = {
    BAD, BAD, BAD, BAD, BAD, BAD, BAD, BAD, BAD, 0x9, 0xA, 0xB, BAD, 0xD, 0xE, 0xF,
    BAD, BAD, 0x2, 0x3, BAD, 0x5, 0x6, 0x7, BAD, 0x0, 0x8, 0x1, BAD, 0x4, 0xC, BAD,
};

/* Samples the line into 21 bits. High bits at the end merge into the idle level, so missing bits
 * are 1. More than 3 of them make an invalid code. */
static bool gcr_line(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz, uint32_t rate_hz,
                     uint32_t *out) {
  uint32_t line = 0, bits = 0;
  size_t i = 0;
  while (i < count && PANIO_PULSE_LEVEL(pulses[i])) i++;
  for (; i < count; i++) {
    uint64_t scaled = (uint64_t)PANIO_PULSE_TICKS(pulses[i]) * 5 * rate_hz;
    uint32_t run = div_round(scaled, (uint64_t)tick_hz * 4);
    bool level = PANIO_PULSE_LEVEL(pulses[i]);
    if (run > GCR_LINE_BITS - bits) {
      if (!level) return false;
      break;
    }
    line = line << run | (level ? (1u << run) - 1 : 0);
    bits += run;
  }
  uint32_t missing = GCR_LINE_BITS - bits;
  *out = line << missing | ((1u << missing) - 1);
  return true;
}

bool panio_dshot_decode_gcr(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz,
                            uint32_t rate_hz, uint16_t *out_erpm_frame, uint32_t *out_period_us) {
  uint32_t line, value = 0;
  if (!gcr_line(pulses, count, tick_hz, rate_hz, &line)) return false;
  uint32_t gcr = line ^ line >> 1;
  for (unsigned shift = 20; shift > 0; shift -= 5) {
    uint8_t nibble = GCR_NIBBLES[(gcr >> (shift - 5)) & 0x1Fu];
    if (nibble == BAD) return false;
    value = value << 4 | nibble;
  }
  if (((value ^ value >> 4 ^ value >> 8 ^ value >> 12) & 0xFu) != 0xFu) return false;
  uint32_t payload = value >> 4;
  *out_erpm_frame = (uint16_t)payload;
  *out_period_us = payload == 0xFFFu ? 0 : (payload & 0x1FFu) << (payload >> 9);
  return true;
}

/* NEC infrared */

#define NEC_LEAD_US 9000u
#define NEC_SPACE_US 4500u
#define NEC_REPEAT_SPACE_US 2250u
#define NEC_SHORT_US 562u
#define NEC_LONG_US 1687u

size_t panio_ir_nec_encode(uint16_t address, uint8_t command, bool extended, panio_pulse_t *out,
                           size_t cap) {
  if (cap < PANIO_IR_NEC_PULSES) return 0;
  uint32_t low = address & 0xFFu, high = extended ? address >> 8 : low ^ 0xFFu;
  uint32_t data = low | high << 8 | (uint32_t)command << 16 | (command ^ 0xFFu) << 24;
  *out++ = PANIO_PULSE(1, NEC_LEAD_US);
  *out++ = PANIO_PULSE(0, NEC_SPACE_US);
  for (unsigned i = 0; i < 32; i++) {
    *out++ = PANIO_PULSE(1, NEC_SHORT_US);
    *out++ = PANIO_PULSE(0, (data >> i) & 1u ? NEC_LONG_US : NEC_SHORT_US);
  }
  *out = PANIO_PULSE(1, NEC_SHORT_US);
  return PANIO_IR_NEC_PULSES;
}

size_t panio_ir_nec_encode_repeat(panio_pulse_t *out, size_t cap) {
  if (cap < PANIO_IR_NEC_REPEAT_PULSES) return 0;
  out[0] = PANIO_PULSE(1, NEC_LEAD_US);
  out[1] = PANIO_PULSE(0, NEC_REPEAT_SPACE_US);
  out[2] = PANIO_PULSE(1, NEC_SHORT_US);
  return PANIO_IR_NEC_REPEAT_PULSES;
}

/* Within 25% of the nominal width. */
static bool is_pulse(panio_pulse_t pulse, bool level, uint32_t tick_hz, uint32_t nominal_us) {
  uint32_t us = pulse_us(pulse, tick_hz), slack = nominal_us / 4;
  return PANIO_PULSE_LEVEL(pulse) == level && us >= nominal_us - slack && us <= nominal_us + slack;
}

/* Reads 32 bits and the final mark. */
static bool nec_data(const panio_pulse_t *pulses, bool mark, uint32_t tick_hz, uint32_t *out) {
  uint32_t data = 0;
  for (unsigned i = 0; i < 32; i++) {
    if (!is_pulse(*pulses++, mark, tick_hz, NEC_SHORT_US)) return false;
    panio_pulse_t space = *pulses++;
    bool one = is_pulse(space, !mark, tick_hz, NEC_LONG_US);
    if (!one && !is_pulse(space, !mark, tick_hz, NEC_SHORT_US)) return false;
    data |= (uint32_t)one << i;
  }
  *out = data;
  return is_pulse(*pulses, mark, tick_hz, NEC_SHORT_US);
}

bool panio_ir_nec_decode(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz,
                         panio_ir_nec_t *out) {
  if (count < PANIO_IR_NEC_REPEAT_PULSES) return false;
  bool mark = PANIO_PULSE_LEVEL(pulses[0]);
  if (!is_pulse(pulses[0], mark, tick_hz, NEC_LEAD_US)) return false;
  if (count <= PANIO_IR_NEC_REPEAT_PULSES + 1) {
    if (!is_pulse(pulses[1], !mark, tick_hz, NEC_REPEAT_SPACE_US)) return false;
    if (!is_pulse(pulses[2], mark, tick_hz, NEC_SHORT_US)) return false;
    *out = (panio_ir_nec_t){.repeat = true};
    return true;
  }
  uint32_t data;
  if (count != PANIO_IR_NEC_PULSES && count != PANIO_IR_NEC_PULSES + 1) return false;
  if (!is_pulse(pulses[1], !mark, tick_hz, NEC_SPACE_US)) return false;
  if (!nec_data(pulses + 2, mark, tick_hz, &data)) return false;
  if (((data >> 16 ^ data >> 24) & 0xFFu) != 0xFFu) return false;
  bool extended = ((data ^ data >> 8) & 0xFFu) != 0xFFu;
  *out = (panio_ir_nec_t){.address = (uint16_t)(extended ? data & 0xFFFFu : data & 0xFFu),
                          .command = (uint8_t)(data >> 16),
                          .extended = extended};
  return true;
}

/* 1-Wire and DHT11 */

uint8_t panio_onewire_crc8(const uint8_t *data, size_t len) {
  unsigned crc = 0;
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (unsigned bit = 0; bit < 8; bit++) crc = crc & 1u ? crc >> 1 ^ 0x8Cu : crc >> 1;
  }
  return (uint8_t)crc;
}

/* Microseconds. Nominal: response 83 low + 87 high, bits 54 low + 24 or 71 high. */
#define DHT_MIN_US 15u
#define DHT_ONE_US 48u
#define DHT_RESPONSE_US 68u
#define DHT_MAX_US 100u
#define DHT_BIT_PULSES 80u

static bool dht_bytes(const panio_pulse_t *pulses, uint32_t tick_hz, uint8_t bytes[5]) {
  for (unsigned bit = 0; bit < 40; bit++) {
    panio_pulse_t low = *pulses++, high = *pulses++;
    uint32_t low_us = pulse_us(low, tick_hz), high_us = pulse_us(high, tick_hz);
    if (PANIO_PULSE_LEVEL(low) || !PANIO_PULSE_LEVEL(high)) return false;
    if (low_us < DHT_MIN_US || low_us > DHT_RESPONSE_US) return false;
    if (high_us < DHT_MIN_US || high_us > DHT_MAX_US) return false;
    bytes[bit / 8] = (uint8_t)(bytes[bit / 8] << 1 | (high_us > DHT_ONE_US));
  }
  return true;
}

bool panio_dht11_decode(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz,
                        panio_dht11_t *out) {
  size_t start = count > 0 && PANIO_PULSE_LEVEL(pulses[0]) ? 1 : 0;
  if (count < start + DHT_BIT_PULSES) return false;
  if (pulse_us(pulses[start], tick_hz) > DHT_RESPONSE_US) {
    if (!is_pulse(pulses[start], false, tick_hz, 83)) return false;
    if (!is_pulse(pulses[start + 1], true, tick_hz, 87)) return false;
    start += 2;
  }
  uint8_t bytes[5] = {0};
  /* The sensor ends with one more low before the line idles. */
  if (count < start + DHT_BIT_PULSES || count > start + DHT_BIT_PULSES + 2) return false;
  if (!dht_bytes(pulses + start, tick_hz, bytes)) return false;
  if (((bytes[0] + bytes[1] + bytes[2] + bytes[3]) & 0xFF) != bytes[4]) return false;
  int tenths = bytes[2] * 10 + (bytes[3] & 0x7F);
  out->humidity_tenths = (uint16_t)(bytes[0] * 10 + bytes[1]);
  out->temperature_tenths = (int16_t)(bytes[3] & 0x80 ? -tenths : tenths);
  return true;
}

bool panio_ds18b20_parse_scratchpad(const uint8_t scratchpad[9], int32_t *out_millicelsius) {
  uint8_t config = scratchpad[4];
  if (panio_onewire_crc8(scratchpad, 8) != scratchpad[8]) return false;
  if ((config & 0x9Fu) != 0x1Fu) return false;
  unsigned undefined_bits = 3u - (config >> 5);
  unsigned raw = (unsigned)scratchpad[1] << 8 | scratchpad[0];
  int32_t sixteenths = (int16_t)(raw >> undefined_bits << undefined_bits);
  *out_millicelsius = sixteenths * 125 / 2;
  return true;
}

/* 433 MHz OOK */

size_t panio_ook_encode(uint32_t code, uint8_t bits, uint16_t short_us, uint16_t long_us,
                        uint16_t sync_low_us, panio_pulse_t *out, size_t cap) {
  size_t count = 2u * bits + (sync_low_us != 0 ? 2u : 0u);
  if (bits == 0 || bits > 32 || cap < count) return 0;
  if (short_us == 0 || short_us >= long_us || long_us > MAX_TICKS) return 0;
  if (sync_low_us > MAX_TICKS) return 0;
  if (sync_low_us != 0) {
    *out++ = PANIO_PULSE(1, short_us);
    *out++ = PANIO_PULSE(0, sync_low_us);
  }
  for (unsigned bit = bits; bit-- > 0;) {
    bool one = (code >> bit) & 1u;
    *out++ = PANIO_PULSE(1, one ? long_us : short_us);
    *out++ = PANIO_PULSE(0, one ? short_us : long_us);
  }
  return count;
}

typedef struct {
  uint32_t tick_hz, short_us, long_us;
} ook_timing_t;

typedef enum { OOK_SHORT, OOK_LONG, OOK_GAP, OOK_INVALID } ook_width_t;

static ook_width_t ook_width(panio_pulse_t pulse, const ook_timing_t *t) {
  uint32_t us = pulse_us(pulse, t->tick_hz);
  if (PANIO_PULSE_TICKS(pulse) == 0 || us > t->long_us + t->long_us / 2) return OOK_GAP;
  if (us <= t->short_us / 2) return OOK_INVALID;
  return us > (t->short_us + t->long_us) / 2 ? OOK_LONG : OOK_SHORT;
}

/* pulses holds 1 or 2 entries: the low is missing if the capture ended there. */
static bool is_ook_sync(const panio_pulse_t *pulses, size_t count, const ook_timing_t *t) {
  if (!PANIO_PULSE_LEVEL(pulses[0]) || ook_width(pulses[0], t) != OOK_SHORT) return false;
  return count == 1 || (!PANIO_PULSE_LEVEL(pulses[1]) && ook_width(pulses[1], t) == OOK_GAP);
}

bool panio_ook_decode(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz,
                      uint16_t short_us, uint16_t long_us, uint8_t expected_bits,
                      uint32_t *out_code) {
  const ook_timing_t timing = {tick_hz, short_us, long_us};
  if (expected_bits == 0 || expected_bits > 32 || short_us >= long_us) return false;
  if (count >= 2 && is_ook_sync(pulses, 2, &timing)) {
    pulses += 2;
    count -= 2;
  }
  size_t data = 2u * expected_bits;
  if (count < data || count > data + 2) return false;
  if (count > data && !is_ook_sync(pulses + data, count - data, &timing)) return false;
  uint32_t code = 0;
  for (size_t i = 0; i < data; i += 2) {
    ook_width_t high = ook_width(pulses[i], &timing), low = ook_width(pulses[i + 1], &timing);
    if (!PANIO_PULSE_LEVEL(pulses[i]) || PANIO_PULSE_LEVEL(pulses[i + 1])) return false;
    if (high > OOK_LONG || low > OOK_LONG || high == low) return false;
    code = code << 1 | (high == OOK_LONG);
  }
  *out_code = code;
  return true;
}
