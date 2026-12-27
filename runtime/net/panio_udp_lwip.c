#if defined(PANIO_USE_UDP) && PANIO_USE_UDP

#include "panio_net_internal.h"
#include "lwip/ip_addr.h"
#include "lwip/pbuf.h"
#include "lwip/udp.h"

typedef struct {
  uint32_t ip_be;
  uint16_t port;
  uint16_t len : 15;
  uint16_t truncated : 1;
} packet_t;

typedef struct {
  uint64_t deadline_us;
  panio_udp_err_t *out_err;
  uint8_t *buf;
  char *out_ip;
  uint16_t *out_port;
  uint16_t *out_len;
  uint16_t cap;
  uint8_t task_id;
} reader_t;

typedef struct {
  struct udp_pcb *pcb;
  uint8_t *storage;
  uint16_t max_packet;
  uint8_t depth, tail, count;
  reader_t reader;
  packet_t packets[PANIO_UDP_MAX_QUEUE];
} slot_t;

static slot_t slots[PANIO_UDP_MAX_SLOTS];

static bool valid_slot(uint8_t slot) {
  return panio_net_on_radio_core() && slot < PANIO_UDP_MAX_SLOTS;
}

static void wake(uint8_t task_id, panio_udp_err_t *result, panio_udp_err_t err) {
  *result = err;
  panio_net_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
}

static void finish(reader_t *reader, panio_udp_err_t err) {
  panio_udp_err_t *result = reader->out_err;
  reader->out_err = NULL;
  wake(reader->task_id, result, err);
}

static uint64_t panio_net_expire(uint64_t now) {
  uint64_t next = UINT64_MAX;
  for (size_t i = 0; i < PANIO_UDP_MAX_SLOTS; i++) {
    reader_t *reader = &slots[i].reader;
    if (reader->out_err == NULL) continue;
    if (reader->deadline_us <= now) finish(reader, PANIO_UDP_TIMEOUT);
    else if (reader->deadline_us < next) next = reader->deadline_us;
  }
  return next;
}

static uint8_t *payload(slot_t *slot, uint8_t index) {
  return slot->storage + index * slot->max_packet;
}

static void deliver(slot_t *slot) {
  reader_t *reader = &slot->reader;
  const packet_t *packet = &slot->packets[slot->tail];
  ip4_addr_t ip = {.addr = packet->ip_be};
  uint16_t len = LWIP_MIN(packet->len, reader->cap);
  bool overflow = packet->truncated || len < packet->len;
  if (len > 0) memcpy(reader->buf, payload(slot, slot->tail), len);
  ip4addr_ntoa_r(&ip, reader->out_ip, 16);
  *reader->out_port = packet->port;
  *reader->out_len = len;
  slot->tail = (slot->tail + 1) % slot->depth;
  slot->count--;
  finish(reader, overflow ? PANIO_UDP_BUFFER_OVERFLOW : PANIO_UDP_OK);
}

static void on_received(void *context, struct udp_pcb *pcb, struct pbuf *p,
                        const ip_addr_t *ip, uint16_t port) {
  slot_t *slot = context;
  (void)pcb;
  if (slot->count < slot->depth) {
    uint8_t head = (slot->tail + slot->count) % slot->depth;
    uint16_t cap = LWIP_MIN(p->tot_len, slot->max_packet);
    uint16_t len = pbuf_copy_partial(p, payload(slot, head), cap, 0);
    slot->packets[head] = (packet_t){ip4_addr_get_u32(ip_2_ip4(ip)), port, len, len < p->tot_len};
    slot->count++;
  }
  pbuf_free(p);
  if (slot->reader.out_err != NULL) deliver(slot);
}

static struct udp_pcb *open_socket(slot_t *slot, uint16_t port) {
  struct udp_pcb *pcb = udp_new();
  if (pcb == NULL) return NULL;
  ip_set_option(pcb, SOF_BROADCAST | SOF_REUSEADDR);
  if (udp_bind(pcb, IP_ADDR_ANY, port) != ERR_OK) {
    udp_remove(pcb);
    return NULL;
  }
  udp_recv(pcb, on_received, slot);
  return pcb;
}

panio_err_t panio_hal_udp_bind(uint8_t slot, uint16_t port, uint8_t *rx_storage,
                               uint16_t max_packet, uint8_t queue_depth, uint16_t *out_port) {
  if (!valid_slot(slot) || !rx_storage || !out_port) return PANIO_ERR_INVALID;
  if (!max_packet || max_packet > PANIO_UDP_MAX_PACKET) return PANIO_ERR_INVALID;
  if (!queue_depth || queue_depth > PANIO_UDP_MAX_QUEUE) return PANIO_ERR_INVALID;
  slot_t *target = &slots[slot];
  if (target->pcb != NULL) return PANIO_ERR_BUSY;
  if (!panio_net_start("panio_udp")) return PANIO_ERR_BUS;
  panio_net_lock();
  target->pcb = open_socket(target, port);
  if (target->pcb != NULL) {
    target->storage = rx_storage;
    target->max_packet = max_packet;
    target->depth = queue_depth;
    *out_port = target->pcb->local_port;
  }
  panio_net_unlock();
  return target->pcb != NULL ? PANIO_OK : PANIO_ERR_BUS;
}

bool panio_hal_udp_is_open(uint8_t slot) {
  return valid_slot(slot) && slots[slot].pcb != NULL;
}

uint16_t panio_hal_udp_port(uint8_t slot) {
  return panio_hal_udp_is_open(slot) ? slots[slot].pcb->local_port : 0;
}

void panio_hal_udp_close(uint8_t slot) {
  if (!panio_hal_udp_is_open(slot)) return;
  slot_t *target = &slots[slot];
  panio_net_lock();
  udp_remove(target->pcb);
  if (target->reader.out_err != NULL) finish(&target->reader, PANIO_UDP_CLOSED);
  *target = (slot_t){0};
  panio_net_unlock();
}

/* lwIP also accepts shortened and octal addresses. Require dotted decimal. */
static bool parse_ip(const char *text, ip_addr_t *ip) {
  char canonical[16];
  if (!ip4addr_aton(text, ip_2_ip4(ip))) return false;
  ip4addr_ntoa_r(ip_2_ip4(ip), canonical, sizeof canonical);
  return strcmp(text, canonical) == 0;
}

static panio_udp_err_t send_packet(slot_t *slot, const char *ip, uint16_t port,
                                   const uint8_t *data, uint16_t len) {
  ip_addr_t address = IPADDR4_INIT(0);
  if (slot->pcb == NULL) return PANIO_UDP_CLOSED;
  if (!port || !parse_ip(ip, &address)) return PANIO_UDP_INVALID_ADDR;
  if (len > slot->max_packet) return PANIO_UDP_BUFFER_OVERFLOW;
  panio_net_lock();
  struct pbuf *p = pbuf_alloc(PBUF_TRANSPORT, len, PBUF_RAM);
  err_t err = ERR_MEM;
  if (p != NULL) {
    err = len > 0 ? pbuf_take(p, data, len) : ERR_OK;
    if (err == ERR_OK) err = udp_sendto(slot->pcb, p, &address, port);
    pbuf_free(p);
  }
  panio_net_unlock();
  return err == ERR_OK ? PANIO_UDP_OK : PANIO_UDP_IO_ERROR;
}

panio_err_t panio_hal_udp_send_async(uint8_t slot, const char *ip, uint16_t port,
                                     const uint8_t *data, uint16_t len, uint8_t task_id,
                                     panio_udp_err_t *out_err) {
  if (!valid_slot(slot) || !ip || (len > 0 && !data) || !out_err) return PANIO_ERR_INVALID;
  wake(task_id, out_err, send_packet(&slots[slot], ip, port, data, len));
  return PANIO_OK;
}

static void receive(slot_t *slot, reader_t reader, uint32_t timeout_ms) {
  *reader.out_len = 0;
  *reader.out_port = 0;
  reader.out_ip[0] = '\0';
  if (slot->pcb == NULL) {
    finish(&reader, PANIO_UDP_CLOSED);
    return;
  }
  reader.deadline_us = timeout_ms == PANIO_UDP_NO_TIMEOUT
                           ? UINT64_MAX
                           : panio_net_now_us() + timeout_ms * UINT64_C(1000);
  slot->reader = reader;
  if (slot->count) deliver(slot);
  else if (!timeout_ms) finish(&slot->reader, PANIO_UDP_TIMEOUT);
  else panio_net_set_deadline(reader.deadline_us);
}

panio_err_t panio_hal_udp_recv_async(uint8_t slot, uint8_t *buf, uint16_t cap,
                                     uint32_t timeout_ms, uint16_t *out_len,
                                     char out_ip[16], uint16_t *out_port,
                                     uint8_t task_id, panio_udp_err_t *out_err) {
  if (!valid_slot(slot) || (cap > 0 && !buf) || !out_len || !out_ip || !out_port || !out_err)
    return PANIO_ERR_INVALID;
  slot_t *target = &slots[slot];
  bool open = target->pcb != NULL;
  if (open) panio_net_lock();
  bool busy = target->reader.out_err != NULL;
  if (!busy) {
    reader_t reader = {.buf = buf, .cap = cap, .out_len = out_len, .out_ip = out_ip,
                       .out_port = out_port, .task_id = task_id, .out_err = out_err};
    receive(target, reader, timeout_ms);
  }
  if (open) panio_net_unlock();
  return busy ? PANIO_ERR_BUSY : PANIO_OK;
}

#else

typedef int panio_udp_lwip_unused_t;

#endif
