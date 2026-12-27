/* DHCP server for an access point. Each lease belongs to a MAC address and survives a restart of
 * the access point. */

#include "panio_dhcp.h"

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI

#include <string.h>

#include "lwip/def.h"
#include "lwip/netif.h"
#include "lwip/pbuf.h"
#include "lwip/prot/dhcp.h"
#include "lwip/prot/iana.h"
#include "lwip/udp.h"

#define LEASES 8
#define LEASE_SECONDS 3600
#define MAC_BYTES 6
#define MALFORMED UINT32_MAX /* neither a message type nor an address that a client may name */

typedef struct {
  uint8_t mac[MAC_BYTES];
  bool taken;
  uint32_t renewed_ms;
} lease_t;

static struct udp_pcb *server;
static lease_t leases[LEASES];

static bool is_free(const lease_t *lease) {
  return !lease->taken || panio_hal_now_ms() - lease->renewed_ms > LEASE_SECONDS * 1000u;
}

/* The client's own lease, or else one that nobody holds. */
static lease_t *find_lease(const uint8_t *mac) {
  lease_t *unused = NULL;
  for (size_t i = 0; i < LEASES; i++) {
    lease_t *lease = &leases[i];
    if (lease->taken && memcmp(lease->mac, mac, MAC_BYTES) == 0) return lease;
    if (unused == NULL && is_free(lease)) unused = lease;
  }
  return unused;
}

static uint32_t read_number(const struct pbuf *request, size_t at, uint8_t bytes) {
  uint32_t value = 0;
  for (uint8_t i = 0; i < bytes; i++)
    value = value << 8 | pbuf_get_at(request, (uint16_t)(at + i));
  return value;
}

/* Returns 0 without the option, and MALFORMED when it or one before it does not fit. */
static uint32_t read_option(const struct pbuf *request, uint8_t code, uint8_t expected_len) {
  size_t at = DHCP_OPTIONS_OFS;
  while (at + 1 < request->tot_len) {
    uint8_t found = pbuf_get_at(request, (uint16_t)at);
    uint8_t len = pbuf_get_at(request, (uint16_t)(at + 1));
    if (found == DHCP_OPTION_END) return 0;
    if (found == DHCP_OPTION_PAD) {
      at++;
      continue;
    }
    if (at + 2u + len > request->tot_len) return MALFORMED;
    if (found == code) return len == expected_len ? read_number(request, at + 2, len) : MALFORMED;
    at += 2u + len;
  }
  return 0;
}

static uint8_t *put_option(uint8_t *at, uint8_t code, uint32_t value) {
  uint32_t ordered = lwip_htonl(value);
  *at++ = code;
  *at++ = sizeof ordered;
  memcpy(at, &ordered, sizeof ordered);
  return at + sizeof ordered;
}

/* Phones take a network without a DNS server for broken, so the router poses as one. */
static uint8_t *put_configuration(uint8_t *at, const struct netif *netif, uint32_t router) {
  at = put_option(at, DHCP_OPTION_LEASE_TIME, LEASE_SECONDS);
  at = put_option(at, DHCP_OPTION_SUBNET_MASK, lwip_ntohl(netif_ip4_netmask(netif)->addr));
  at = put_option(at, DHCP_OPTION_ROUTER, router);
  return put_option(at, DHCP_OPTION_DNS_SERVER, router);
}

/* address is 0 in a refusal. Broadcasts, since the client has no address yet. */
static void reply(struct netif *netif, const struct pbuf *request, uint8_t type, uint32_t address) {
  struct pbuf *packet = pbuf_alloc(PBUF_TRANSPORT, sizeof(struct dhcp_msg), PBUF_RAM);
  if (packet == NULL) return;
  uint32_t router = lwip_ntohl(netif_ip4_addr(netif)->addr);
  struct dhcp_msg *message = packet->payload;
  memset(message, 0, sizeof *message);
  pbuf_copy_partial(request, message, DHCP_SNAME_OFS, 0);
  message->op = DHCP_BOOTREPLY;
  message->hops = 0;
  message->secs = 0;
  message->siaddr.addr = 0;
  message->giaddr.addr = 0;
  if (type != DHCP_ACK) message->ciaddr.addr = 0;
  message->yiaddr.addr = lwip_htonl(address);
  message->cookie = PP_HTONL(DHCP_MAGIC_COOKIE);
  uint8_t *at = message->options;
  *at++ = DHCP_OPTION_MESSAGE_TYPE;
  *at++ = DHCP_OPTION_MESSAGE_TYPE_LEN;
  *at++ = type;
  at = put_option(at, DHCP_OPTION_SERVER_ID, router);
  if (address != 0) at = put_configuration(at, netif, router);
  *at = DHCP_OPTION_END;
  udp_sendto_if(server, packet, IP_ADDR_BROADCAST, LWIP_IANA_PORT_DHCP_CLIENT, netif);
  pbuf_free(packet);
}

static uint32_t requested_address(const struct pbuf *request) {
  uint32_t address = read_option(request, DHCP_OPTION_REQUESTED_IP, sizeof address);
  return address != 0 ? address : read_number(request, offsetof(struct dhcp_msg, ciaddr), 4);
}

static bool is_request(const struct pbuf *packet) {
  return packet->tot_len >= DHCP_OPTIONS_OFS && pbuf_get_at(packet, 0) == DHCP_BOOTREQUEST &&
         pbuf_get_at(packet, offsetof(struct dhcp_msg, hlen)) == MAC_BYTES &&
         read_number(packet, offsetof(struct dhcp_msg, cookie), 4) == DHCP_MAGIC_COOKIE;
}

/* A client that asks for an address from another network is refused, so that it starts over. */
static void answer(struct netif *netif, const struct pbuf *request) {
  uint8_t mac[MAC_BYTES];
  if (!is_request(request)) return;
  uint32_t router = lwip_ntohl(netif_ip4_addr(netif)->addr);
  uint32_t type = read_option(request, DHCP_OPTION_MESSAGE_TYPE, DHCP_OPTION_MESSAGE_TYPE_LEN);
  uint32_t chosen_server = read_option(request, DHCP_OPTION_SERVER_ID, sizeof chosen_server);
  if (type != DHCP_DISCOVER && type != DHCP_REQUEST) return;
  if (chosen_server != 0 && chosen_server != router) return;
  pbuf_copy_partial(request, mac, sizeof mac, offsetof(struct dhcp_msg, chaddr));
  lease_t *lease = find_lease(mac);
  if (lease == NULL) return;
  uint32_t address = router + 1 + (uint32_t)(lease - leases);
  if (type == DHCP_REQUEST && requested_address(request) != address) {
    reply(netif, request, DHCP_NAK, 0);
    return;
  }
  memcpy(lease->mac, mac, sizeof mac);
  lease->taken = true;
  lease->renewed_ms = panio_hal_now_ms();
  reply(netif, request, type == DHCP_DISCOVER ? DHCP_OFFER : DHCP_ACK, address);
}

static void on_packet(void *netif, struct udp_pcb *pcb, struct pbuf *request,
                      const ip_addr_t *address, u16_t port) {
  (void)pcb, (void)address, (void)port;
  answer(netif, request);
  pbuf_free(request);
}

/* Bound to netif, because a station link may see the DHCP requests of its own network. */
bool panio_dhcp_start(struct netif *netif) {
  panio_dhcp_stop();
  server = udp_new();
  if (server == NULL) return false;
  udp_bind_netif(server, netif);
  udp_recv(server, on_packet, netif);
  if (udp_bind(server, IP_ADDR_ANY, LWIP_IANA_PORT_DHCP_SERVER) == ERR_OK) return true;
  panio_dhcp_stop();
  return false;
}

void panio_dhcp_stop(void) {
  if (server != NULL) udp_remove(server);
  server = NULL;
}

#else

typedef int panio_dhcp_unused_t;

#endif
