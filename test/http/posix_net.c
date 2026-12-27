#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif
#include "posix_net.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#if PANIO_CORES > 1
#include <pthread.h>
#endif

#ifndef PANIO_TCP_SEND_TIMEOUT_MS
#define PANIO_TCP_SEND_TIMEOUT_MS 10000u
#endif

typedef enum { IDLE, ACCEPT, RECV, SEND } action_t;

typedef struct {
  int fd;
  action_t action;
  uint8_t task, flags;
  panio_tcp_err_t *err;
  uint64_t deadline;
  uint16_t *received, size;
  uint8_t *rx;
  const uint8_t *tx;
} slot_t;

static _Thread_local int listener = -1;
static _Thread_local uint16_t bound_port;
static _Thread_local slot_t slots[PANIO_TCP_MAX_SLOTS];
static _Thread_local uint8_t count;
static _Thread_local uint32_t irq_depth;
static _Thread_local bool armed;
static _Thread_local uint32_t alarm_ms;

static uint64_t now_us(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts)) abort();
  return (uint64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

uint32_t panio_hal_now_us(void) { return (uint32_t)now_us(); }
uint32_t panio_hal_now_ms(void) { return (uint32_t)(now_us() / 1000); }

void panio_hal_arm_alarm_ms(uint32_t target_ms) {
  alarm_ms = target_ms;
  armed = true;
}

uint32_t panio_hal_irq_save(void) { return irq_depth++; }
void panio_hal_irq_restore(uint32_t state) { irq_depth = state; }
void panio_hal_uart_log(const char *msg) { fprintf(stderr, "%s\n", msg); }
_Noreturn void panio_hal_reset(void) { exit(2); }

static bool nonblocking(int fd) {
  int flags = fcntl(fd, F_GETFL);
  return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

#if PANIO_CORES > 1
static _Thread_local uint8_t core;
static int pipes[PANIO_CORES][2];
static pthread_t worker;

static void *launch(void *arg) {
  core = 1;
  (*(void (**)(void))arg)();
  return NULL;
}

void panio_hal_core1_launch(void (*entry)(void)) {
  static void (*start)(void);
  start = entry;
  if (pthread_create(&worker, NULL, launch, &start)) abort();
}

void posix_net_join(void) {
  if (pthread_join(worker, NULL)) abort();
}

uint8_t panio_hal_core_id(void) { return core; }

void panio_hal_core_notify(uint8_t target_core) {
  for (;;) {
    if (write(pipes[target_core][1], "x", 1) == 1 || errno == EAGAIN) return;
    if (errno != EINTR) abort();
  }
}

static void drain_pipe(int fd) {
  char buf[64];
  while (read(fd, buf, sizeof buf) > 0) {
  }
}
#endif

void panio_hal_init(void) {
#if PANIO_CORES > 1
  for (uint8_t i = 0; i < PANIO_CORES; i++) {
    if (pipe(pipes[i]) || !nonblocking(pipes[i][0]) || !nonblocking(pipes[i][1])) abort();
  }
#endif
}

panio_err_t panio_hal_tcp_listen(uint16_t port, uint8_t max_conns) {
  if (!max_conns || max_conns > PANIO_TCP_MAX_SLOTS) return PANIO_ERR_INVALID;
  if (listener != -1) return PANIO_ERR_BUSY;
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return PANIO_ERR_BUS;
  struct sockaddr_in addr = {
      .sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  socklen_t len = sizeof addr;
  int yes = 1;
  if (!nonblocking(fd) || setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes) ||
      bind(fd, (struct sockaddr *)&addr, len) || listen(fd, max_conns) ||
      getsockname(fd, (struct sockaddr *)&addr, &len)) {
    close(fd);
    return PANIO_ERR_BUS;
  }
  listener = fd;
  bound_port = ntohs(addr.sin_port);
  count = max_conns;
  for (uint8_t i = 0; i < count; i++) slots[i] = (slot_t){.fd = -1};
  return PANIO_OK;
}

uint16_t panio_hal_tcp_port(void) { return bound_port; }

static void finish(slot_t *s, panio_tcp_err_t result) {
  if (result == PANIO_TCP_CLOSED || result == PANIO_TCP_IO_ERROR) {
    if (s->fd >= 0) close(s->fd);
    s->fd = -1;
  }
  if (s->action == IDLE) return;
  if (s->action == RECV && result != PANIO_TCP_OK) *s->received = 0;
  *s->err = result;
  s->action = IDLE;
  s->deadline = 0;
  if (!panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = s->task}))
    abort();
}

static bool retryable(void) {
  return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR;
}

bool panio_hal_tcp_is_open(uint8_t slot) {
  if (slot >= count) return false;
  slot_t *s = &slots[slot];
  if (s->fd < 0 || s->action == ACCEPT) return false;
  char b;
  ssize_t n = recv(s->fd, &b, 1, MSG_PEEK | MSG_DONTWAIT);
  if (n > 0 || (n < 0 && retryable())) return true;
  finish(s, PANIO_TCP_CLOSED);
  return false;
}

void panio_hal_tcp_close(uint8_t slot) {
  if (slot < count) finish(&slots[slot], PANIO_TCP_CLOSED);
}

void panio_hal_tcp_stop(void) {
  for (uint8_t i = 0; i < count; i++) panio_hal_tcp_close(i);
  if (listener >= 0) close(listener);
  listener = -1;
  count = 0;
  bound_port = 0;
}

static panio_err_t start(uint8_t slot, slot_t op) {
  if (slot >= count || !op.err) return PANIO_ERR_INVALID;
  slot_t *s = &slots[slot];
  if (s->action != IDLE) return PANIO_ERR_BUSY;
  if (op.action == ACCEPT && s->fd >= 0) return PANIO_ERR_BUSY;
  if (op.action != ACCEPT && s->fd < 0) return PANIO_ERR_INVALID;
  op.fd = s->fd;
  *s = op;
  if (op.action == SEND && !op.size) finish(s, PANIO_TCP_OK);
  return PANIO_OK;
}

panio_err_t panio_hal_tcp_accept_async(uint8_t slot, uint8_t task_id, panio_tcp_err_t *out_err) {
  return start(slot, (slot_t){.action = ACCEPT, .task = task_id, .err = out_err});
}

panio_err_t panio_hal_tcp_recv_async(uint8_t slot, uint8_t *buf, uint16_t cap, uint32_t timeout_ms,
                                     uint16_t *out_len, uint8_t task_id, panio_tcp_err_t *out_err) {
  if (!buf || !cap || !out_len) return PANIO_ERR_INVALID;
  uint64_t due = timeout_ms == PANIO_TCP_NO_TIMEOUT ? UINT64_MAX : now_us() / 1000 + timeout_ms;
  return start(slot, (slot_t){.action = RECV,
                              .task = task_id,
                              .err = out_err,
                              .rx = buf,
                              .size = cap,
                              .received = out_len,
                              .deadline = due});
}

static uint64_t send_deadline(void) { return now_us() / 1000 + PANIO_TCP_SEND_TIMEOUT_MS; }

panio_err_t panio_hal_tcp_send_async(uint8_t slot, const uint8_t *data, uint16_t len, uint8_t flags,
                                     uint8_t task_id, panio_tcp_err_t *out_err) {
  if (len && !data) return PANIO_ERR_INVALID;
  return start(slot, (slot_t){.action = SEND,
                              .task = task_id,
                              .err = out_err,
                              .tx = data,
                              .size = len,
                              .flags = flags,
                              .deadline = send_deadline()});
}

static void io_error(slot_t *s) {
  if (retryable()) return;
  finish(s, errno == ECONNRESET || errno == EPIPE ? PANIO_TCP_CLOSED : PANIO_TCP_IO_ERROR);
}

static void accept_one(slot_t *s) {
  s->fd = accept(listener, NULL, NULL);
  if (s->fd < 0) {
    io_error(s);
    return;
  }
  bool ok = nonblocking(s->fd);
#ifdef SO_NOSIGPIPE
  int yes = 1;
  ok = ok && setsockopt(s->fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof yes) == 0;
#endif
  finish(s, ok ? PANIO_TCP_OK : PANIO_TCP_IO_ERROR);
}

static void transfer(slot_t *s) {
  int flags = 0;
#ifdef MSG_NOSIGNAL
  flags |= MSG_NOSIGNAL;
#endif
#ifdef MSG_MORE
  if (s->flags & PANIO_TCP_SEND_MORE) flags |= MSG_MORE;
#endif
  ssize_t n =
      s->action == RECV ? recv(s->fd, s->rx, s->size, 0) : send(s->fd, s->tx, s->size, flags);
  if (n < 0) {
    io_error(s);
  } else if (n == 0) {
    finish(s, PANIO_TCP_CLOSED);
  } else if (s->action == RECV) {
    *s->received = (uint16_t)n;
    finish(s, PANIO_TCP_OK);
  } else {
    s->tx += n;
    s->size -= (uint16_t)n;
    if (!s->size) finish(s, PANIO_TCP_OK);
    else s->deadline = send_deadline();
  }
}

static bool has_deadline(const slot_t *s) {
  return (s->action == RECV || s->action == SEND) && s->deadline != UINT64_MAX;
}

static int poll_timeout(void) {
  uint64_t now = now_us() / 1000;
  uint64_t wait = UINT64_MAX;
  if (armed) {
    int32_t delta = (int32_t)(alarm_ms - (uint32_t)now);
    if (delta <= 0) return 0;
    wait = (uint32_t)delta;
  }
  for (uint8_t i = 0; i < count; i++) {
    if (!has_deadline(&slots[i])) continue;
    if (slots[i].deadline <= now) return 0;
    uint64_t remaining = slots[i].deadline - now;
    if (remaining < wait) wait = remaining;
  }
  if (wait == UINT64_MAX) return -1;
  return wait > INT_MAX ? INT_MAX : (int)wait;
}

void panio_hal_sleep_until_irq(void) {
  struct pollfd fds[PANIO_TCP_MAX_SLOTS + 1];
  nfds_t n = count;
  for (uint8_t i = 0; i < count; i++) {
    slot_t *s = &slots[i];
    int fd = s->action == ACCEPT ? listener : s->fd;
    fds[i] = (struct pollfd){.fd = s->action == IDLE ? -1 : fd,
                             .events = s->action == SEND ? POLLOUT : POLLIN};
  }
#if PANIO_CORES > 1
  fds[n++] = (struct pollfd){.fd = pipes[core][0], .events = POLLIN};
#endif
  if (poll(fds, n, poll_timeout()) < 0) {
    if (errno != EINTR) abort();
    return;
  }
#if PANIO_CORES > 1
  if (fds[count].revents) drain_pipe(fds[count].fd);
#endif
  uint64_t now = now_us() / 1000;
  if (armed && (int32_t)((uint32_t)now - alarm_ms) >= 0) armed = false;
  for (uint8_t i = 0; i < count; i++) {
    slot_t *s = &slots[i];
    if (fds[i].revents) {
      if (s->action == ACCEPT)
        accept_one(s);
      else
        transfer(s);
    }
    if (has_deadline(s) && s->deadline <= now) finish(s, PANIO_TCP_TIMEOUT);
  }
}
