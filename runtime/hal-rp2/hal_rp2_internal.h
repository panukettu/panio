#ifndef PANIO_HAL_RP2_INTERNAL_H
#define PANIO_HAL_RP2_INTERNAL_H

#include "panio_hal.h"

#ifdef PANIO_BOARD_CYW43

/* The wireless LED, Wi-Fi and BLE share the chip. Only the first call has an effect; all report
 * whether the chip can be used. Radio callbacks run on the core that calls first. */
bool panio_rp2_cyw43_init(void);

#endif

#endif
