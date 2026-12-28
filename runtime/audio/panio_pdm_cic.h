#ifndef PANIO_PDM_CIC_H
#define PANIO_PDM_CIC_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* PDM bits per PCM sample. */
#define PANIO_PDM_CIC_OSR 64u

/* Third-order CIC decimator. The caller owns the state, one per microphone. Fields are private. */
typedef struct {
  uint32_t integrator[3], comb[3];
  int32_t dc_x, dc_y; /* dc_y has 8 fractional bits */
  uint8_t pending;    /* bytes in the unfinished sample */
  bool msb_first, dc_block;
} panio_pdm_cic_t;

/* A NULL argument does nothing and returns 0.
 * msb_first: bit 7 of each byte was sampled first.
 * dc_block: high-pass with a corner of 1/1608 of the PCM rate, 10 Hz at 16 kHz. */
void panio_pdm_cic_init(panio_pdm_cic_t *cic, bool msb_first, bool dc_block);

/* Writes one sample per 8 bytes and returns the count. A constant 1 or 0 input is full scale.
 * Always consumes all of pdm_bytes: a partial sample carries over to the next call, and samples
 * beyond pcm_cap are lost. A pcm_cap of pdm_len / 8 + 1 always fits. pcm_out may be NULL if pcm_cap
 * is 0. */
size_t panio_pdm_cic_process(panio_pdm_cic_t *cic, const uint8_t *pdm_bytes, size_t pdm_len,
                             int16_t *pcm_out, size_t pcm_cap);

#endif
