#include "panio_pdm_cic.h"

#include <string.h>

void panio_pdm_cic_init(panio_pdm_cic_t *cic, bool msb_first, bool dc_block) {
  if (cic == NULL) return;
  memset(cic, 0, sizeof *cic);
  cic->msb_first = msb_first;
  cic->dc_block = dc_block;
}

static unsigned reverse_bits(unsigned byte) {
  byte = (byte & 0x0Fu) << 4 | byte >> 4;
  byte = (byte & 0x33u) << 2 | (byte >> 2 & 0x33u);
  return (byte & 0x55u) << 1 | (byte >> 1 & 0x55u);
}

/* The integrators wrap. The combs undo that, because the result fits in 32 bits. */
static void integrate(panio_pdm_cic_t *cic, unsigned byte) {
  uint32_t a = cic->integrator[0], b = cic->integrator[1], c = cic->integrator[2];
  if (cic->msb_first) byte = reverse_bits(byte);
  for (unsigned bits = byte | 0x100u; bits > 1; bits >>= 1) {
    a += (bits & 1u) ? UINT32_C(1) : UINT32_MAX;
    b += a;
    c += b;
  }
  cic->integrator[0] = a;
  cic->integrator[1] = b;
  cic->integrator[2] = c;
}

/* Returns -64^3..64^3. */
static int32_t comb(panio_pdm_cic_t *cic) {
  uint32_t value = cic->integrator[2];
  for (unsigned i = 0; i < 3; i++) {
    uint32_t previous = cic->comb[i];
    cic->comb[i] = value;
    value -= previous;
  }
  return (int32_t)(value + UINT32_C(0x100000)) - INT32_C(0x100000);
}

/* Rounds down. A plain >> of a negative value is implementation-defined. */
static int32_t shift_right(int32_t value, unsigned bits) {
  return value < 0 ? ~(~value >> bits) : value >> bits;
}

/* y[n] = x[n] - x[n-1] + (1 - 1/256) * y[n-1]. |y| <= 2 * 64^3, so dc_y stays within 2^27. */
static int32_t block_dc(panio_pdm_cic_t *cic, int32_t x) {
  cic->dc_y += (x - cic->dc_x) * 256 - shift_right(cic->dc_y, 8);
  cic->dc_x = x;
  return shift_right(cic->dc_y, 8);
}

static int16_t to_pcm(int32_t value) {
  int32_t sample = shift_right(value + 4, 3);
  if (sample > INT16_MAX) return INT16_MAX;
  if (sample < INT16_MIN) return INT16_MIN;
  return (int16_t)sample;
}

size_t panio_pdm_cic_process(panio_pdm_cic_t *cic, const uint8_t *pdm_bytes, size_t pdm_len,
                             int16_t *pcm_out, size_t pcm_cap) {
  if (cic == NULL || pdm_bytes == NULL || (pcm_out == NULL && pcm_cap != 0)) return 0;
  size_t written = 0;
  for (size_t i = 0; i < pdm_len; i++) {
    integrate(cic, pdm_bytes[i]);
    if (++cic->pending < PANIO_PDM_CIC_OSR / 8) continue;
    cic->pending = 0;
    int32_t value = comb(cic);
    if (cic->dc_block) value = block_dc(cic, value);
    if (written < pcm_cap) pcm_out[written++] = to_pcm(value);
  }
  return written;
}
