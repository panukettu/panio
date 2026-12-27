/* TCP server over lwIP's raw API, shared by the ESP32 and RP2 HALs.
 *
 * lwIP and the timer call back in their own context, while calls from the executor take lwIP's
 * lock. A connection that no slot waits for yet is queued together with the data it receives. */

#include "panio_hal.h"

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP

#include "lwip/ip.h"
#include "lwip/pbuf.h"
#include "lwip/priv/tcp_priv.h"
#include "lwip/tcp.h"

#ifdef ESP_PLATFORM
#include "esp_timer.h"
#include "hal_esp32_internal.h"
#include "lwip/tcpip.h"
#else
#include "hal_rp2_internal.h"
#include "pico/cyw43_arch.h"
#endif

#define NEVER UINT64_MAX
#define MIN_BACKLOG 4 /* a browser opens this many connections at once */
#define MAX_RECEIVED (2 * TCP_MSS)
#define MAX_CHUNK 1460

#ifndef PANIO_TCP_SEND_TIMEOUT_MS
#define PANIO_TCP_SEND_TIMEOUT_MS 10000u
#endif

/* A peer that vanished is noticed after a minute. */
#define KEEPALIVE_IDLE_MS 30000
#define KEEPALIVE_INTERVAL_MS 10000
#define KEEPALIVE_PROBES 3

/* ---- Platform ---- */

static void expire(void);

#ifdef ESP_PLATFORM

static esp_timer_handle_t timer;

static bool on_radio_core(void) { return panio_esp32_on_radio_core(); }
static void lock(void) { LOCK_TCPIP_CORE(); }
static void unlock(void) { UNLOCK_TCPIP_CORE(); }
static void push(panio_isr_event_t event) { panio_esp32_push(0, event); }
static uint64_t now_us(void) { return (uint64_t)esp_timer_get_time(); }

static void on_timer(void *context) {
  (void)context;
  lock();
  expire();
  unlock();
}

static bool start_network(void) {
  const esp_timer_create_args_t args = {.callback = on_timer, .name = "panio_tcp"};
  if (panio_esp32_netif_init() != ESP_OK) return false;
  return timer != NULL || esp_timer_create(&args, &timer) == ESP_OK;
}

/* sys_timeout would not wake lwIP's sleeping thread. */
static void set_timer(uint64_t deadline_us) {
  uint64_t now = now_us();
  esp_timer_stop(timer);
  esp_timer_start_once(timer, deadline_us > now ? deadline_us - now : 0);
}

#else

static bool on_radio_core(void) { return get_core_num() == 0; }
static void lock(void) { cyw43_arch_lwip_begin(); }
static void unlock(void) { cyw43_arch_lwip_end(); }
static void push(panio_isr_event_t event) { panio_rt_isr_push(event); }
static uint64_t now_us(void) { return time_us_64(); }
static bool start_network(void) { return panio_rp2_cyw43_init(); }

static void on_timer(async_context_t *context, async_at_time_worker_t *worker) {
  (void)context, (void)worker;
  expire();
}

static async_at_time_worker_t timer = {.do_work = on_timer};

static void set_timer(uint64_t deadline_us) {
  async_context_t *context = cyw43_arch_async_context();
  async_context_remove_at_time_worker(context, &timer);
  async_context_add_at_time_worker_at(context, &timer, from_us_since_boot(deadline_us));
}

#endif

/* ---- State, guarded by lwIP's lock ---- */

typedef struct {
  panio_tcp_err_t *out_err; /* NULL while no task waits */
  uint8_t task_id;
} waiter_t;

typedef struct slot slot_t;

typedef struct connection {
  struct tcp_pcb *pcb; /* NULL in an unused entry */
  struct pbuf *received;
  slot_t *slot;            /* NULL while queued */
  struct connection *next; /* in the queue */
  bool ended;              /* by the peer, which may still receive */
} connection_t;

struct slot {
  connection_t *connection;
  waiter_t accept;
  waiter_t recv;
  waiter_t send;
  uint8_t *rx;
  uint16_t *rx_len;
  uint64_t rx_deadline_us;
  uint64_t tx_deadline_us;
  const uint8_t *tx;
  uint16_t rx_cap;
  uint16_t tx_left;
  uint8_t tx_flags;
};

static struct tcp_pcb *listener;
static volatile uint16_t bound_port; /* 0 without a listener, for either core to read */
static uint8_t slot_count;           /* of the last listen, 0 before the first */
static slot_t slots[PANIO_TCP_MAX_SLOTS];
static connection_t connections[2 * PANIO_TCP_MAX_SLOTS]; /* of the slots and in the queue */
static connection_t *queue;                               /* oldest first */
static uint64_t timer_us = NEVER;

static void begin(waiter_t *waiter, uint8_t task_id, panio_tcp_err_t *out_err) {
  waiter->task_id = task_id;
  waiter->out_err = out_err;
}

static void finish(waiter_t *waiter, panio_tcp_err_t err) {
  if (waiter->out_err == NULL) return;
  *waiter->out_err = err;
  waiter->out_err = NULL;
  push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = waiter->task_id});
}

static void finish_recv(slot_t *slot, panio_tcp_err_t err, uint16_t len) {
  *slot->rx_len = len;
  finish(&slot->recv, err);
}

static void finish_send(slot_t *slot, panio_tcp_err_t err) {
  slot->tx_deadline_us = 0;
  finish(&slot->send, err);
}

/* ---- Receive ---- */

/* Only here does the peer's window open again. */
static uint16_t take_received(connection_t *connection, uint8_t *to, uint16_t cap) {
  uint16_t len = pbuf_copy_partial(connection->received, to, cap, 0);
  connection->received = pbuf_free_header(connection->received, len);
  tcp_recved(connection->pcb, len);
  return len;
}

/* Data goes before the end of the connection, except to a task that waits for the end only. */
static void serve_recv(slot_t *slot) {
  connection_t *connection = slot->connection;
  if (slot->recv.out_err == NULL) return;
  if (connection != NULL && connection->received != NULL && slot->rx_cap > 0) {
    finish_recv(slot, PANIO_TCP_OK, take_received(connection, slot->rx, slot->rx_cap));
    /* lwIP would offer what on_received refused again only after up to 250 ms. */
    if (connection->pcb->refused_data != NULL) tcp_process_refused_data(connection->pcb);
  } else if (connection == NULL || connection->ended) {
    finish_recv(slot, PANIO_TCP_CLOSED, 0);
  }
}

/* ---- Deadlines ---- */

static void set_deadline(uint64_t deadline_us) {
  if (deadline_us >= timer_us) return;
  timer_us = deadline_us;
  set_timer(deadline_us);
}

/* One timer serves all slots. A wait may have finished or made progress since it was armed. */
static void expire(void) {
  uint64_t now = now_us();
  uint64_t next = NEVER;
  for (size_t i = 0; i < PANIO_TCP_MAX_SLOTS; i++) {
    slot_t *slot = &slots[i];
    if (slot->recv.out_err != NULL) {
      if (slot->rx_deadline_us <= now) finish_recv(slot, PANIO_TCP_TIMEOUT, 0);
      else if (slot->rx_deadline_us < next) next = slot->rx_deadline_us;
    }
    if (slot->send.out_err != NULL) {
      if (slot->tx_deadline_us <= now) finish_send(slot, PANIO_TCP_TIMEOUT);
      else if (slot->tx_deadline_us < next) next = slot->tx_deadline_us;
    }
  }
  timer_us = NEVER;
  set_deadline(next);
}

/* ---- Send ---- */

static err_t write_chunk(struct tcp_pcb *pcb, slot_t *slot) {
  uint16_t room = (uint16_t)LWIP_MIN(tcp_sndbuf(pcb), MAX_CHUNK);
  uint16_t len = LWIP_MIN(slot->tx_left, room);
  bool more = len < slot->tx_left || (slot->tx_flags & PANIO_TCP_SEND_MORE) != 0;
  uint8_t flags = (slot->tx_flags & PANIO_TCP_SEND_STATIC) != 0 ? 0 : TCP_WRITE_FLAG_COPY;
  if (len == 0) return ERR_MEM;
  err_t err = tcp_write(pcb, slot->tx, len, more ? flags | TCP_WRITE_FLAG_MORE : flags);
  if (err != ERR_OK) return err;
  slot->tx += len;
  slot->tx_left = (uint16_t)(slot->tx_left - len);
  return ERR_OK;
}

/* Completes once lwIP holds all bytes. Until then, acknowledgements and polls continue it. */
static void serve_send(slot_t *slot) {
  if (slot->send.out_err == NULL) return;
  if (slot->connection == NULL) {
    finish_send(slot, PANIO_TCP_CLOSED);
    return;
  }
  struct tcp_pcb *pcb = slot->connection->pcb;
  uint16_t before = slot->tx_left;
  err_t err = ERR_OK;
  while (slot->tx_left > 0 && err == ERR_OK) err = write_chunk(pcb, slot);
  if (err != ERR_OK || (slot->tx_flags & PANIO_TCP_SEND_MORE) == 0) tcp_output(pcb);
  if (err != ERR_MEM) {
    finish_send(slot, err == ERR_OK ? PANIO_TCP_OK : PANIO_TCP_IO_ERROR);
  } else if (!slot->tx_deadline_us || slot->tx_left < before) {
    slot->tx_deadline_us = now_us() + (uint64_t)PANIO_TCP_SEND_TIMEOUT_MS * 1000u;
    set_deadline(slot->tx_deadline_us);
  }
}

/* ---- Connections ---- */

static void enqueue(connection_t *connection) {
  connection_t **link = &queue;
  while (*link != NULL) link = &(*link)->next;
  *link = connection;
}

static void dequeue(connection_t *connection) {
  connection_t **link = &queue;
  while (*link != connection) link = &(*link)->next;
  *link = connection->next;
  connection->next = NULL;
}

static void serve_accept(slot_t *slot) {
  connection_t *connection = queue;
  if (slot->accept.out_err == NULL || connection == NULL) return;
  dequeue(connection);
  tcp_backlog_accepted(connection->pcb);
  connection->slot = slot;
  slot->connection = connection;
  finish(&slot->accept, PANIO_TCP_OK);
}

/* Drops what was received and wakes the tasks that wait for the connection. */
static void release(connection_t *connection) {
  slot_t *slot = connection->slot;
  if (connection->received != NULL) pbuf_free(connection->received);
  if (slot == NULL) dequeue(connection);
  *connection = (connection_t){0};
  if (slot == NULL) return;
  slot->connection = NULL;
  serve_recv(slot);
  serve_send(slot);
}

static err_t discard_received(void *context, struct tcp_pcb *pcb, struct pbuf *packet, err_t err) {
  (void)context, (void)err;
  if (packet != NULL) {
    tcp_recved(pcb, packet->tot_len);
    pbuf_free(packet);
  }
  return ERR_OK;
}

/* Leaves lwIP to send what is queued. It would reset the connection over unread data, and with that
 * lose the response. That includes the data that on_received refused. */
static void disconnect(connection_t *connection) {
  struct tcp_pcb *pcb = connection->pcb;
  tcp_arg(pcb, NULL);
  tcp_recv(pcb, discard_received);
  if (pcb->refused_data != NULL) tcp_process_refused_data(pcb);
  tcp_recv(pcb, NULL);
  tcp_sent(pcb, NULL);
  tcp_poll(pcb, NULL, 0);
  tcp_err(pcb, NULL);
  if (connection->received != NULL) tcp_recved(pcb, connection->received->tot_len);
  release(connection);
  if (tcp_close(pcb) != ERR_OK) tcp_abort(pcb);
}

/* ---- lwIP callbacks ---- */

static err_t on_received(void *context, struct tcp_pcb *pcb, struct pbuf *packet, err_t err) {
  connection_t *connection = context;
  struct pbuf *received = connection->received;
  (void)pcb, (void)err;
  if (packet == NULL) connection->ended = true;
  else if (received == NULL) connection->received = packet;
  else if (received->tot_len + packet->tot_len > MAX_RECEIVED) return ERR_MEM;
  else pbuf_cat(received, packet);
  if (connection->slot != NULL) serve_recv(connection->slot);
  return ERR_OK;
}

/* Every 500 ms, because a send that ran out of memory may have nothing left to be acknowledged. */
static err_t on_poll(void *context, struct tcp_pcb *pcb) {
  slot_t *slot = ((connection_t *)context)->slot;
  (void)pcb;
  if (slot != NULL) serve_send(slot);
  return ERR_OK;
}

static err_t on_sent(void *context, struct tcp_pcb *pcb, u16_t len) {
  (void)len;
  return on_poll(context, pcb);
}

/* lwIP has already freed the PCB. */
static void on_error(void *context, err_t err) {
  (void)err;
  release(context);
}

static void configure(struct tcp_pcb *pcb, connection_t *connection) {
  tcp_arg(pcb, connection);
  tcp_recv(pcb, on_received);
  tcp_sent(pcb, on_sent);
  tcp_poll(pcb, on_poll, 1);
  tcp_err(pcb, on_error);
  tcp_nagle_disable(pcb);
  ip_set_option(pcb, SOF_KEEPALIVE);
  pcb->keep_idle = KEEPALIVE_IDLE_MS;
  pcb->keep_intvl = KEEPALIVE_INTERVAL_MS;
  pcb->keep_cnt = KEEPALIVE_PROBES;
}

static connection_t *unused_connection(void) {
  for (size_t i = 0; i < LWIP_ARRAYSIZE(connections); i++)
    if (connections[i].pcb == NULL) return &connections[i];
  return NULL;
}

/* lwIP reports with pcb NULL that it is out of PCBs. It resets a connection that is not accepted,
 * but leaves a client to try again while the backlog is full. */
static err_t on_accept(void *context, struct tcp_pcb *pcb, err_t err) {
  connection_t *connection = unused_connection();
  (void)context;
  if (pcb == NULL || err != ERR_OK) return ERR_VAL;
  if (connection == NULL) return ERR_MEM;
  connection->pcb = pcb;
  configure(pcb, connection);
  tcp_backlog_delayed(pcb);
  enqueue(connection);
  for (size_t i = 0; i < PANIO_TCP_MAX_SLOTS; i++) serve_accept(&slots[i]);
  return ERR_OK;
}

/* ---- HAL ---- */

/* For port 0, lwIP picks one. SOF_REUSEADDR allows a restart while old connections are still in
 * TIME_WAIT. */
static struct tcp_pcb *open_listener(uint16_t port, uint8_t max_conns) {
  struct tcp_pcb *pcb = tcp_new();
  struct tcp_pcb *listening = NULL;
  if (pcb == NULL) return NULL;
  ip_set_option(pcb, SOF_REUSEADDR);
  if (tcp_bind(pcb, IP_ADDR_ANY, port) == ERR_OK)
    listening = tcp_listen_with_backlog(pcb, LWIP_MAX(max_conns, MIN_BACKLOG));
  if (listening == NULL) tcp_close(pcb);
  else tcp_accept(listening, on_accept);
  return listening;
}

panio_err_t panio_hal_tcp_listen(uint16_t port, uint8_t max_conns) {
  if (!on_radio_core()) return PANIO_ERR_INVALID;
  if (max_conns == 0 || max_conns > PANIO_TCP_MAX_SLOTS) return PANIO_ERR_INVALID;
  if (listener != NULL) return PANIO_ERR_BUSY;
  if (!start_network()) return PANIO_ERR_BUS;
  lock();
  listener = open_listener(port, max_conns);
  if (listener != NULL) bound_port = listener->local_port;
  unlock();
  if (listener == NULL) return PANIO_ERR_BUS;
  slot_count = max_conns;
  return PANIO_OK;
}

void panio_hal_tcp_stop(void) {
  if (!on_radio_core() || listener == NULL) return;
  lock();
  tcp_close(listener);
  listener = NULL;
  bound_port = 0;
  for (size_t i = 0; i < LWIP_ARRAYSIZE(connections); i++)
    if (connections[i].pcb != NULL) disconnect(&connections[i]);
  for (size_t i = 0; i < PANIO_TCP_MAX_SLOTS; i++) finish(&slots[i].accept, PANIO_TCP_CLOSED);
  unlock();
}

uint16_t panio_hal_tcp_port(void) { return bound_port; }

/* The lock exists from the first listen on. */
static bool is_usable(uint8_t slot) { return on_radio_core() && slot < slot_count; }

panio_err_t panio_hal_tcp_accept_async(uint8_t slot, uint8_t task_id, panio_tcp_err_t *out_err) {
  if (!is_usable(slot) || listener == NULL || out_err == NULL) return PANIO_ERR_INVALID;
  slot_t *target = &slots[slot];
  lock();
  bool busy = target->accept.out_err != NULL || target->connection != NULL;
  if (!busy) {
    begin(&target->accept, task_id, out_err);
    serve_accept(target);
  }
  unlock();
  return busy ? PANIO_ERR_BUSY : PANIO_OK;
}

panio_err_t panio_hal_tcp_recv_async(uint8_t slot, uint8_t *buf, uint16_t cap, uint32_t timeout_ms,
                                     uint16_t *out_len, uint8_t task_id, panio_tcp_err_t *out_err) {
  if (!is_usable(slot) || out_err == NULL || out_len == NULL) return PANIO_ERR_INVALID;
  if (cap > 0 && buf == NULL) return PANIO_ERR_INVALID;
  slot_t *target = &slots[slot];
  lock();
  bool busy = target->recv.out_err != NULL;
  if (!busy) {
    begin(&target->recv, task_id, out_err);
    target->rx = buf;
    target->rx_cap = cap;
    target->rx_len = out_len;
    target->rx_deadline_us =
        timeout_ms == PANIO_TCP_NO_TIMEOUT ? NEVER : now_us() + timeout_ms * UINT64_C(1000);
    serve_recv(target);
    if (target->recv.out_err != NULL) set_deadline(target->rx_deadline_us);
  }
  unlock();
  return busy ? PANIO_ERR_BUSY : PANIO_OK;
}

panio_err_t panio_hal_tcp_send_async(uint8_t slot, const uint8_t *data, uint16_t len, uint8_t flags,
                                     uint8_t task_id, panio_tcp_err_t *out_err) {
  if (!is_usable(slot) || out_err == NULL) return PANIO_ERR_INVALID;
  if (data == NULL || len == 0) return PANIO_ERR_INVALID;
  slot_t *target = &slots[slot];
  lock();
  bool busy = target->send.out_err != NULL;
  if (!busy) {
    begin(&target->send, task_id, out_err);
    target->tx = data;
    target->tx_left = len;
    target->tx_flags = flags;
    serve_send(target);
  }
  unlock();
  return busy ? PANIO_ERR_BUSY : PANIO_OK;
}

void panio_hal_tcp_close(uint8_t slot) {
  if (!is_usable(slot)) return;
  lock();
  if (slots[slot].connection != NULL) disconnect(slots[slot].connection);
  unlock();
}

/* Open as long as there is something to receive. */
bool panio_hal_tcp_is_open(uint8_t slot) {
  if (!is_usable(slot)) return false;
  lock();
  const connection_t *connection = slots[slot].connection;
  bool open = connection != NULL && (!connection->ended || connection->received != NULL);
  unlock();
  return open;
}

#else

typedef int panio_net_lwip_unused_t;

#endif
