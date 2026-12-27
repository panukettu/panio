#ifndef PANIO_DHCP_H
#define PANIO_DHCP_H

#include "panio_hal.h"

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI

struct netif;

/* Serves the eight addresses that follow the one of netif, and names netif as their router. Both
 * calls need lwIP's lock. Returns false when lwIP is out of memory. */
bool panio_dhcp_start(struct netif *netif);
void panio_dhcp_stop(void);

#endif

#endif
