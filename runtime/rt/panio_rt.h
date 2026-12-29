#ifndef PANIO_RT_H
#define PANIO_RT_H

#include "panio_hal.h"

#if PANIO_CORES > 1
#include <stdatomic.h>
#define PANIO_SHARED _Atomic
#else
#define PANIO_SHARED
#endif

/* Every translation unit linked together must agree on these: they size panio_rt_t. */
#ifndef PANIO_MAX_TASKS
#define PANIO_MAX_TASKS 16
#endif
#ifndef PANIO_MAX_WATCHERS
#define PANIO_MAX_WATCHERS 16
#endif
#ifndef PANIO_MAX_EVENTS
#define PANIO_MAX_EVENTS 16
#endif
#ifndef PANIO_MAX_TIMERS
#define PANIO_MAX_TIMERS 8
#endif
#ifndef PANIO_ISR_RING_CAP
#define PANIO_ISR_RING_CAP 32
#endif

_Static_assert(PANIO_MAX_TASKS >= 1 && PANIO_MAX_TASKS <= 32, "task ids index a 32-bit mask");
_Static_assert(PANIO_MAX_WATCHERS <= 255 && PANIO_MAX_EVENTS <= 255 && PANIO_MAX_TIMERS <= 255,
               "registration counts are uint8_t");
_Static_assert((PANIO_ISR_RING_CAP & (PANIO_ISR_RING_CAP - 1)) == 0 && PANIO_ISR_RING_CAP <= 128,
               "PANIO_ISR_RING_CAP must be a power of two <= 128");
_Static_assert(PANIO_ISR_RING_CAP > PANIO_MAX_TASKS,
               "PANIO_ISR_RING_CAP must exceed PANIO_MAX_TASKS: one slot per task is reserved for wakes");

#define PANIO_TASK_NONE 0xFF

typedef struct panio_rt panio_rt_t;

typedef enum { PANIO_POLL_PENDING = 0, PANIO_POLL_READY } panio_poll_t;

typedef struct {
  panio_rt_t *rt;
  uint8_t task_id;
} panio_ctx_t;

/* Before returning PENDING a task arranges exactly one wake: a sleep, an async HAL operation, or a
 * channel call that returned false. READY frees the task slot. */
typedef panio_poll_t (*panio_poll_fn_t)(void *frame, const panio_ctx_t *ctx);
typedef void (*panio_cb_t)(void *user_ctx);
typedef void (*panio_event_cb_t)(const panio_isr_event_t *event, void *user_ctx);
/* Checks conditions from where the last call left off, runs at most one handler, and returns false
 * once it reaches the end so waiting tasks get their turn. */
typedef bool (*panio_check_fn_t)(void);

typedef struct {
  panio_poll_fn_t poll;
  void *frame;
  uint32_t wake_at_ms;
} panio_task_t;

typedef struct {
  panio_cb_t cb;
  void *user_ctx;
} panio_watcher_t;

typedef struct {
  panio_event_cb_t cb;
  void *user_ctx;
} panio_listener_t;

typedef struct {
  panio_cb_t cb;
  void *user_ctx;
  uint32_t period_ms;
  uint32_t next_ms;
} panio_timer_t;

#if PANIO_MAX_TASKS <= 8
typedef uint8_t panio_task_mask_t;
#else
typedef uint32_t panio_task_mask_t;
#endif

/* One executor per core. Fields are private to panio_rt.c. */
struct panio_rt {
  PANIO_SHARED uint32_t dirty_mask;
#if PANIO_CORES > 1
  PANIO_SHARED uint8_t core;
#endif
  PANIO_SHARED volatile uint8_t isr_head;
  PANIO_SHARED volatile uint8_t isr_tail;
  uint8_t watcher_count;
  uint8_t listener_count;
  uint8_t timer_count;
  uint8_t has_met : 1;
  uint8_t check_phase : 2; /* 0 = from start, 1 = mid-handlers, 2 = mid-waiters */
  uint8_t next_waiter : 5; /* tasks take turns, so that none keeps the others waiting */
  uint8_t unsettled;       /* cycles since the last check of conditions */
  PANIO_SHARED panio_task_mask_t runnable_mask;
  panio_task_mask_t sleeping_mask;
  panio_task_mask_t waiting_mask; /* tasks that check a condition at the end of each cycle */
  panio_check_fn_t check;
  panio_task_t tasks[PANIO_MAX_TASKS];
  panio_watcher_t watchers[PANIO_MAX_WATCHERS];
  panio_listener_t listeners[PANIO_MAX_EVENTS];
  panio_timer_t timers[PANIO_MAX_TIMERS];
  uint16_t listener_keys[PANIO_MAX_EVENTS];
  uint8_t watcher_bits[PANIO_MAX_WATCHERS];
  volatile panio_isr_event_t isr_ring[PANIO_ISR_RING_CAP];
};

/* Call after panio_hal_init, on the core that will run rt, before enabling any event source. */
void panio_rt_init(panio_rt_t *rt);

/* Returns the task id, or PANIO_TASK_NONE when the task table is full. */
uint8_t panio_rt_spawn(panio_rt_t *rt, panio_poll_fn_t poll, void *frame);
/* Cancels a pending sleep of the task. Not callable from ISRs: push PANIO_EVENT_TASK_WAKE there. */
void panio_rt_wake_task(panio_rt_t *rt, uint8_t task_id);
void panio_rt_sleep_ms(panio_rt_t *rt, uint8_t task_id, uint32_t delay_ms);

/* Registrations return false when their table is full. Durations are 1..INT32_MAX ms. */
bool panio_rt_every(panio_rt_t *rt, uint32_t period_ms, panio_cb_t cb, void *user_ctx);
bool panio_rt_on_event(panio_rt_t *rt, uint8_t event_type, uint8_t source_id, panio_event_cb_t cb,
                       void *user_ctx);
bool panio_rt_watch(panio_rt_t *rt, uint8_t bit, panio_cb_t cb, void *user_ctx);

/* bit is 0..31. With PANIO_CORES > 1 this and panio_rt_wake_task are callable from either core. */
void panio_rt_mark_dirty(panio_rt_t *rt, uint8_t bit);

/* Calls check at the end of each cycle, once the watchers of all changes have run. After a handler
 * or a task that goes on, the next condition waits for the next cycle. */
void panio_rt_on_settled(panio_rt_t *rt, panio_check_fn_t check);

/* Polls the task again at the end of each cycle; return PENDING next. On each of those polls, call
 * one of the others with the state of the condition, and return PENDING while the result is false.
 * With a time limit, call panio_rt_sleep_ms first. */
void panio_rt_wait(const panio_ctx_t *ctx);
bool panio_rt_until(const panio_ctx_t *ctx, bool is_met);
bool panio_rt_until_due(const panio_ctx_t *ctx, bool is_met, bool *in_time);

/* Runs one executor cycle and returns whether any work ran. */
bool panio_rt_step(panio_rt_t *rt);
/* Returns false when no timer or sleep is pending. */
bool panio_rt_next_deadline_ms(const panio_rt_t *rt, uint32_t *out_ms);
void panio_rt_run(panio_rt_t *rt);

/* ---- Channel<T, N>: lock-free SPSC, zero-initialized storage is a valid empty channel ---- */

typedef struct {
  panio_rt_t *rt;
  PANIO_SHARED uint8_t parked; /* task_id + 1, 0 = nobody */
} panio_waiter_t;

typedef struct {
  PANIO_SHARED uint16_t head; /* positions run over [0, 2N) so full and empty differ for any N */
  PANIO_SHARED uint16_t tail;
  panio_waiter_t sender;
  panio_waiter_t receiver;
} panio_channel_t;

bool panio_channel_reserve(panio_channel_t *ch, uint16_t cap, const panio_ctx_t *ctx, uint16_t *slot);
void panio_channel_publish(panio_channel_t *ch, uint16_t cap);
bool panio_channel_peek(panio_channel_t *ch, uint16_t cap, const panio_ctx_t *ctx, uint16_t *slot);
void panio_channel_release(panio_channel_t *ch, uint16_t cap);
/* Number of queued items. */
uint16_t panio_channel_len(panio_channel_t *ch, uint16_t cap);

/* Declares name_t, name_try_send, name_try_recv and name_len.
 * When a call returns false, a non-NULL ctx has parked that task: return PENDING and retry once
 * polled again. Pass NULL to not wait (required outside tasks). */
#define PANIO_CHANNEL_DECL(name, T, N)                                                             \
  typedef struct {                                                                                 \
    panio_channel_t core;                                                                          \
    T slots[N];                                                                                    \
  } name##_t;                                                                                      \
  static inline bool name##_try_send(name##_t *ch, const panio_ctx_t *ctx, T value) {              \
    uint16_t slot;                                                                                 \
    if (!panio_channel_reserve(&ch->core, (N), ctx, &slot)) return false;                          \
    ch->slots[slot] = value;                                                                       \
    panio_channel_publish(&ch->core, (N));                                                         \
    return true;                                                                                   \
  }                                                                                                \
  static inline bool name##_try_recv(name##_t *ch, const panio_ctx_t *ctx, T *out) {               \
    uint16_t slot;                                                                                 \
    if (!panio_channel_peek(&ch->core, (N), ctx, &slot)) return false;                             \
    *out = ch->slots[slot];                                                                        \
    panio_channel_release(&ch->core, (N));                                                         \
    return true;                                                                                   \
  }                                                                                                \
  __attribute__((unused)) static inline uint16_t name##_len(name##_t *ch) {                        \
    return panio_channel_len(&ch->core, (N));                                                      \
  }                                                                                                \
  _Static_assert((N) >= 1 && (N) <= 32767, "channel capacity must be 1..32767")

#endif
