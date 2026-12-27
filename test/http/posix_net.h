#ifndef PANIO_POSIX_NET_H
#define PANIO_POSIX_NET_H

#include "panio_hal.h"

/* Standalone host HAL for the executor and TCP. Each executor polls its own slots. */
#if PANIO_CORES > 1
void posix_net_join(void);
#endif
#endif
