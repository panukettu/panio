#ifndef PANIO_HAL_RP2_INTERNAL_H
#define PANIO_HAL_RP2_INTERNAL_H

#include "panio_hal.h"

/* A non-NULL callback receives acknowledged completions on the claiming core. */
typedef void (*panio_rp2_dma_cb_t)(uint8_t channel, void *ctx);
int panio_rp2_dma_claim(panio_rp2_dma_cb_t cb, void *ctx);
void panio_rp2_dma_release(int channel);

#ifdef PICO_BUILD

#include "hardware/pio.h"

bool panio_rp2_pio_claim(const pio_program_t *prog, PIO *out_pio, uint *out_sm, uint *out_offset);
void panio_rp2_pio_release(const pio_program_t *prog, PIO pio, uint sm, uint offset);

#endif

#ifdef PANIO_BOARD_CYW43

/* The wireless LED, Wi-Fi and BLE share the chip. Only the first call has an effect; all report
 * whether the chip can be used. Radio callbacks run on the core that calls first. */
bool panio_rp2_cyw43_init(void);

#endif

#endif
