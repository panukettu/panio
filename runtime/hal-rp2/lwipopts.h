#ifndef PANIO_LWIPOPTS_H
#define PANIO_LWIPOPTS_H

/* One DHCP client, one DNS lookup and one HTTP connection at a time, over the raw API. */

#define NO_SYS 1
#define LWIP_NETCONN 0
#define LWIP_SOCKET 0
#define LWIP_RAW 0
#define LWIP_IPV6 0
#define LWIP_STATS 0
#define IP_FRAG 0
#define IP_REASSEMBLY 0

#define LWIP_DHCP 1
#define LWIP_DHCP_DOES_ACD_CHECK 0
#define LWIP_DNS 1
#define LWIP_NETIF_HOSTNAME 1
#define LWIP_NETIF_TX_SINGLE_PBUF 1 /* the CYW43 driver sends one buffer per packet */

#define MEM_ALIGNMENT 4
#define MEM_SIZE 8000
#define PBUF_POOL_SIZE 12
#define TCP_MSS 1460
#define TCP_WND (4 * TCP_MSS)
#define TCP_SND_BUF (2 * TCP_MSS)

#endif
