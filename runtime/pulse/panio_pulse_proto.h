#ifndef PANIO_PULSE_PROTO_H
#define PANIO_PULSE_PROTO_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Bit 15 is the line level, bits 14..0 are the duration in ticks. */
typedef uint16_t panio_pulse_t;
#define PANIO_PULSE(level, ticks) \
  ((panio_pulse_t)(((uint16_t)((level) ? 1u : 0u) << 15) | ((uint16_t)(ticks) & 0x7FFFu)))
#define PANIO_PULSE_LEVEL(p) (((p) >> 15) != 0u)
#define PANIO_PULSE_TICKS(p) ((uint16_t)((p) & 0x7FFFu))

/* Encoders return the pulse count, or 0 without writing if cap is too small or a duration does not
 * fit the tick rate. Decoders return false without writing if the pulses are not one valid frame.
 * They accept the idle level after a frame as a pulse of any length, of 0 ticks, or not at all.
 * A NULL argument returns 0 or false. */

#define PANIO_DSHOT_PULSES 32u

/* throttle: 0..2047, higher bits are ignored. Bidirectional frames invert the checksum. */
uint16_t panio_dshot_pack(uint16_t throttle, bool telemetry, bool bidirectional);
/* rate_hz: 150000, 300000 or 600000. Bidirectional frames are active low. */
size_t panio_dshot_encode(uint16_t frame, uint32_t tick_hz, uint32_t rate_hz, bool bidirectional,
                          panio_pulse_t *out, size_t cap);
/* Decodes the reply of the ESC, with or without the idle high before it. rate_hz is the rate of the
 * request. Pulses under half a bit are invalid, except for 0 ticks at the end.
 * out_erpm_frame is the 12-bit eeem mmmm mmmm payload. out_period_us is the electrical period
 * m << e, or 0 for a stopped motor (0xFFF) and for extended telemetry (EDT: e != 0 without the top
 * bit of m). Either output may be NULL. */
bool panio_dshot_decode_gcr(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz,
                            uint32_t rate_hz, uint16_t *out_erpm_frame, uint32_t *out_period_us);

#define PANIO_IR_NEC_PULSES 67u
#define PANIO_IR_NEC_REPEAT_PULSES 3u

typedef struct {
  uint16_t address; /* 8 bits unless extended */
  uint8_t command;
  bool extended;
  bool repeat; /* the previous key is still down, the other fields are 0 */
} panio_ir_nec_t;

/* 1 us ticks, level 1 is the 38 kHz mark. Standard frames send only the low address byte. */
size_t panio_ir_nec_encode(uint16_t address, uint8_t command, bool extended, panio_pulse_t *out,
                           size_t cap);
size_t panio_ir_nec_encode_repeat(panio_pulse_t *out, size_t cap);
/* pulses[0] is the leading mark. Its level sets the polarity, since IR receivers are active low.
 * An extended address whose bytes are inverses of each other reads as a standard one. */
bool panio_ir_nec_decode(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz,
                         panio_ir_nec_t *out);

/* CRC-8 of Dallas/Maxim ROM codes and scratchpads. */
uint8_t panio_onewire_crc8(const uint8_t *data, size_t len);

typedef struct {
  uint16_t humidity_tenths;   /* 0.1 %RH */
  int16_t temperature_tenths; /* 0.1 C */
} panio_dht11_t;

/* Takes the 40 data bits, with or without the released line and the 80/80 us response before. */
bool panio_dht11_decode(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz,
                        panio_dht11_t *out);

/* Also rejects a bus stuck low, whose all-zero scratchpad has a valid CRC. */
bool panio_ds18b20_parse_scratchpad(const uint8_t scratchpad[9], int32_t *out_millicelsius);

/* EV1527 / PT2262 at 1 us ticks. Sends the low bits (1..32) of code, MSB first, then a sync of
 * short high + sync_low_us, which has to exceed 1.5 * long_us. 0 leaves the sync out. When a frame
 * repeats, its sync is the preamble of the next one. */
size_t panio_ook_encode(uint32_t code, uint8_t bits, uint16_t short_us, uint16_t long_us,
                        uint16_t sync_low_us, panio_pulse_t *out, size_t cap);
/* Accepts a sync on either side. Short high + a low above 1.5 * long_us, or of 0 ticks at the end,
 * is always a sync. So without a sync after it, a final 1 may run into idle, a final 0 may not. */
bool panio_ook_decode(const panio_pulse_t *pulses, size_t count, uint32_t tick_hz,
                      uint16_t short_us, uint16_t long_us, uint8_t expected_bits,
                      uint32_t *out_code);

#endif
