#include "panio_rt.h"

#include <string.h>

/* Executor that owns each core, so HAL ISRs need no executor pointer. */
static panio_rt_t *core_rt[PANIO_CORES];

static uint8_t current_core(void) {
#if PANIO_CORES > 1
  return panio_hal_core_id();
#else
  return 0;
#endif
}

static panio_task_mask_t task_bit(uint8_t id) { return (panio_task_mask_t)1 << id; }

static uint32_t take_mask(PANIO_SHARED uint32_t *mask) {
#if PANIO_CORES > 1
  return atomic_exchange(mask, 0);
#else
  uint32_t bits = *mask;
  *mask = 0;
  return bits;
#endif
}

static uint8_t take_byte(PANIO_SHARED uint8_t *value) {
#if PANIO_CORES > 1
  return atomic_exchange(value, 0);
#else
  uint8_t byte = *value;
  *value = 0;
  return byte;
#endif
}

static void notify_owner(const panio_rt_t *rt) {
#if PANIO_CORES > 1
  uint8_t owner = atomic_load_explicit(&rt->core, memory_order_relaxed);
  if (owner != panio_hal_core_id()) panio_hal_core_notify(owner);
#else
  (void)rt;
#endif
}

/* Wrap-safe: valid while the two times are less than 2^31 ms apart. */
static bool is_due(uint32_t now_ms, uint32_t deadline_ms) {
  return (int32_t)(now_ms - deadline_ms) >= 0;
}

/* ---- Setup ---- */

void panio_rt_init(panio_rt_t *rt) {
  uint8_t core = current_core();
  /* Core 0 may already be marking state dirty while core 1 starts. */
  size_t start = offsetof(panio_rt_t, isr_head);
  memset((uint8_t *)rt + start, 0, offsetof(panio_rt_t, watchers) - start);
#if PANIO_CORES > 1
  atomic_store_explicit(&rt->core, core, memory_order_relaxed);
#endif
  rt->dirty_mask = 0;
  core_rt[core] = rt;
}

uint8_t panio_rt_spawn(panio_rt_t *rt, panio_poll_fn_t poll, void *frame) {
  for (uint8_t id = 0; id < PANIO_MAX_TASKS; id++) {
    if (rt->tasks[id].poll != NULL) continue;
    rt->tasks[id].poll = poll;
    rt->tasks[id].frame = frame;
    panio_rt_wake_task(rt, id);
    return id;
  }
  return PANIO_TASK_NONE;
}

bool panio_rt_every(panio_rt_t *rt, uint32_t period_ms, panio_cb_t cb, void *user_ctx) {
  if (rt->timer_count == PANIO_MAX_TIMERS) return false;
  panio_timer_t *timer = &rt->timers[rt->timer_count++];
  timer->cb = cb;
  timer->user_ctx = user_ctx;
  timer->period_ms = period_ms;
  timer->next_ms = panio_hal_now_ms() + period_ms;
  return true;
}

static uint16_t event_key(uint8_t type, uint8_t source) { return (uint16_t)type << 8 | source; }

bool panio_rt_on_event(panio_rt_t *rt, uint8_t event_type, uint8_t source_id, panio_event_cb_t cb,
                       void *user_ctx) {
  if (rt->listener_count == PANIO_MAX_EVENTS) return false;
  uint8_t i = rt->listener_count++;
  rt->listeners[i] = (panio_listener_t){cb, user_ctx};
  rt->listener_keys[i] = event_key(event_type, source_id);
  return true;
}

bool panio_rt_watch(panio_rt_t *rt, uint8_t bit, panio_cb_t cb, void *user_ctx) {
  if (rt->watcher_count == PANIO_MAX_WATCHERS) return false;
  uint8_t i = rt->watcher_count++;
  rt->watchers[i] = (panio_watcher_t){cb, user_ctx};
  rt->watcher_bits[i] = bit;
  return true;
}

void panio_rt_on_settled(panio_rt_t *rt, panio_check_fn_t check) { rt->check = check; }

/* ---- Wake sources ---- */

void panio_rt_wake_task(panio_rt_t *rt, uint8_t task_id) {
  rt->runnable_mask |= task_bit(task_id);
  notify_owner(rt);
}

void panio_rt_mark_dirty(panio_rt_t *rt, uint8_t bit) {
  rt->dirty_mask |= (UINT32_C(1) << bit);
  notify_owner(rt);
}

void panio_rt_sleep_ms(panio_rt_t *rt, uint8_t task_id, uint32_t delay_ms) {
  rt->tasks[task_id].wake_at_ms = panio_hal_now_ms() + delay_ms;
  rt->sleeping_mask |= task_bit(task_id);
}

void panio_rt_wait(const panio_ctx_t *ctx) { ctx->rt->waiting_mask |= task_bit(ctx->task_id); }

bool panio_rt_until(const panio_ctx_t *ctx, bool is_met) {
  if (is_met) {
    ctx->rt->has_met = true;
  } else {
    panio_rt_wait(ctx);
  }
  return is_met;
}

/* Every poll cancels the sleep of its task, but wake_at_ms stays. */
bool panio_rt_until_due(const panio_ctx_t *ctx, bool is_met, bool *in_time) {
  *in_time = is_met;
  bool is_late = is_due(panio_hal_now_ms(), ctx->rt->tasks[ctx->task_id].wake_at_ms);
  bool is_over = panio_rt_until(ctx, is_met || is_late);
  if (!is_over) ctx->rt->sleeping_mask |= task_bit(ctx->task_id);
  return is_over;
}

static uint8_t read_index(const PANIO_SHARED volatile uint8_t *index) {
#if PANIO_CORES > 1
  return atomic_load_explicit(index, memory_order_acquire);
#else
  return *index;
#endif
}

static void publish_index(PANIO_SHARED volatile uint8_t *index, uint8_t next) {
#if PANIO_CORES > 1
  atomic_store_explicit(index, next, memory_order_release);
#else
  *index = next;
#endif
}

bool panio_rt_isr_push(panio_isr_event_t event) {
  panio_rt_t *rt = core_rt[current_core()];
  /* A lost wake would hang its task forever, so other events leave one slot per task free. */
  uint8_t limit = event.type == PANIO_EVENT_TASK_WAKE ? PANIO_ISR_RING_CAP
                                                      : PANIO_ISR_RING_CAP - PANIO_MAX_TASKS;
  /* The HAL serializes producers. The indices publish events and freed slots across cores. */
  uint32_t irq = panio_hal_irq_save();
  uint8_t head = read_index(&rt->isr_head);
  bool accepted = (uint8_t)(head - read_index(&rt->isr_tail)) < limit;
  if (accepted) {
    rt->isr_ring[head & (PANIO_ISR_RING_CAP - 1)] = event;
    publish_index(&rt->isr_head, (uint8_t)(head + 1));
  }
  panio_hal_irq_restore(irq);
  return accepted;
}

/* ---- Executor ---- */

static void dispatch_event(panio_rt_t *rt, const panio_isr_event_t *event) {
  if (event->type == PANIO_EVENT_TASK_WAKE) {
    panio_rt_wake_task(rt, event->id);
    return;
  }
  uint16_t key = event_key(event->type, event->id);
  for (uint8_t i = 0; i < rt->listener_count; i++) {
    if (rt->listener_keys[i] != key) continue;
    const panio_listener_t *listener = &rt->listeners[i];
    listener->cb(event, listener->user_ctx);
  }
}

static bool drain_isr_ring(panio_rt_t *rt) {
  uint8_t head = read_index(&rt->isr_head);
  uint8_t tail = read_index(&rt->isr_tail);
  bool worked = tail != head;
  while (tail != head) {
    panio_isr_event_t event = rt->isr_ring[tail & (PANIO_ISR_RING_CAP - 1)];
    publish_index(&rt->isr_tail, ++tail);
    dispatch_event(rt, &event);
  }
  return worked;
}

static bool dispatch_watchers(panio_rt_t *rt) {
  uint32_t dirty = take_mask(&rt->dirty_mask);
  if (dirty == 0) return false;
  bool worked = false;
  for (uint8_t i = 0; i < rt->watcher_count; i++) {
    if ((dirty & (UINT32_C(1) << rt->watcher_bits[i])) == 0) continue;
    const panio_watcher_t *watcher = &rt->watchers[i];
    watcher->cb(watcher->user_ctx);
    worked = true;
  }
  return worked;
}

/* An overdue timer fires once per step until it has caught up, so counts and phase stay exact. */
static bool fire_timers(panio_rt_t *rt, uint32_t now_ms) {
  bool worked = false;
  for (uint8_t i = 0; i < rt->timer_count; i++) {
    panio_timer_t *timer = &rt->timers[i];
    if (!is_due(now_ms, timer->next_ms)) continue;
    timer->next_ms += timer->period_ms;
    timer->cb(timer->user_ctx);
    worked = true;
  }
  return worked;
}

/* A condition with a time limit is checked once more after everything else, not when time is up. */
static panio_task_mask_t due_sleepers(const panio_rt_t *rt, uint32_t now_ms) {
  panio_task_mask_t sleeping = rt->sleeping_mask & ~rt->waiting_mask;
  panio_task_mask_t ready = 0;
  for (uint8_t id = 0; sleeping; id++, sleeping >>= 1) {
    if ((sleeping & 1) && is_due(now_ms, rt->tasks[id].wake_at_ms)) ready |= task_bit(id);
  }
  return ready;
}

static void poll_task(panio_rt_t *rt, uint8_t task_id) {
  panio_task_t *task = &rt->tasks[task_id];
  rt->sleeping_mask &= ~task_bit(task_id);
  rt->waiting_mask &= ~task_bit(task_id);
  if (task->poll == NULL) return;
  const panio_ctx_t ctx = {rt, task_id};
  if (task->poll(task->frame, &ctx) == PANIO_POLL_READY) task->poll = NULL;
}

/* Polls until idle. Rounds are capped so that tasks which keep waking each other cannot starve
 * ISR events and timers; leftovers run in the next step. */
static bool poll_runnable(panio_rt_t *rt, panio_task_mask_t ready) {
  bool worked = false;
  for (uint8_t round = 0; round < PANIO_MAX_TASKS; round++) {
#if PANIO_MAX_TASKS <= 8
    ready |= take_byte(&rt->runnable_mask);
#else
    ready |= take_mask(&rt->runnable_mask);
#endif
    if (ready == 0) break;
    for (uint8_t id = 0; ready != 0; id++, ready >>= 1) {
      if (ready & 1) poll_task(rt, id);
    }
    worked = true;
  }
  return worked;
}

static bool check_waiters(panio_rt_t *rt, uint8_t from, uint8_t to) {
  rt->has_met = false;
  for (uint8_t id = from; id < to && rt->waiting_mask != 0; id++) {
    if ((rt->waiting_mask & task_bit(id)) == 0) continue;
    poll_task(rt, id);
    if (!rt->has_met) continue;
    bool has_more = id + 1 < PANIO_MAX_TASKS;
    rt->next_waiter = has_more ? (uint8_t)(id + 1) : 0;
    rt->check_phase = has_more ? 2 : 0;
    return true;
  }
  return false;
}

static bool check_handlers(panio_rt_t *rt) {
  if (rt->check == NULL || !rt->check()) return false;
  rt->check_phase = 1;
  return true;
}

/* Returns whether a handler ran or a task went on. That ends the checks, because it can change what
 * the others read. Handlers and waiters take turns so a cycle in either does not starve the other. */
static bool check_conditions(panio_rt_t *rt) {
  uint8_t phase = rt->check_phase;
  uint8_t skipped = rt->next_waiter;
  rt->check_phase = 0;
  rt->next_waiter = 0;
  if (phase == 2) {
    return check_waiters(rt, skipped, PANIO_MAX_TASKS) || check_handlers(rt) ||
           check_waiters(rt, 0, skipped);
  }
  if (check_handlers(rt) || check_waiters(rt, 0, PANIO_MAX_TASKS)) return true;
  return phase == 1 && check_handlers(rt);
}

/* Whether no task or watcher has anything left to do. Tasks that never pause for long do not keep
 * conditions from being checked forever. */
static bool is_settled(panio_rt_t *rt) {
  bool is_busy = rt->dirty_mask != 0 || rt->runnable_mask != 0;
  rt->unsettled = is_busy && rt->unsettled < UINT8_MAX ? rt->unsettled + 1 : 0;
  return rt->unsettled == 0;
}

bool panio_rt_step(panio_rt_t *rt) {
  bool worked = drain_isr_ring(rt);
  worked |= dispatch_watchers(rt);
  uint32_t now_ms = panio_hal_now_ms();
  worked |= fire_timers(rt, now_ms);
  worked |= poll_runnable(rt, due_sleepers(rt, now_ms));
  if (is_settled(rt)) worked |= check_conditions(rt);
  return worked;
}

bool panio_rt_next_deadline_ms(const panio_rt_t *rt, uint32_t *out_ms) {
  bool found = false;
  for (uint8_t i = 0; i < rt->timer_count; i++) {
    if (found && is_due(rt->timers[i].next_ms, *out_ms)) continue;
    *out_ms = rt->timers[i].next_ms;
    found = true;
  }
  panio_task_mask_t sleeping = rt->sleeping_mask;
  for (uint8_t id = 0; sleeping != 0; id++, sleeping >>= 1) {
    if ((sleeping & 1) == 0) continue;
    if (found && is_due(rt->tasks[id].wake_at_ms, *out_ms)) continue;
    *out_ms = rt->tasks[id].wake_at_ms;
    found = true;
  }
  return found;
}

static bool has_pending_work(const panio_rt_t *rt) {
  return read_index(&rt->isr_head) != read_index(&rt->isr_tail) || rt->runnable_mask != 0 || rt->dirty_mask != 0;
}

#ifdef __AVR__
__attribute__((OS_task))
#endif
void panio_rt_run(panio_rt_t *rt) {
  for (;;) {
    while (panio_rt_step(rt)) {
    }
    uint32_t deadline_ms;
    bool has_deadline = panio_rt_next_deadline_ms(rt, &deadline_ms);
    if (has_deadline) panio_hal_arm_alarm_ms(deadline_ms);
    /* Recheck with IRQs masked: an ISR may have fired since the last step, also that of the alarm. */
    uint32_t irq = panio_hal_irq_save();
    bool is_late = has_deadline && is_due(panio_hal_now_ms(), deadline_ms);
    if (!is_late && !has_pending_work(rt)) panio_hal_sleep_until_irq();
    panio_hal_irq_restore(irq);
  }
}

/* ---- Channel ---- */

static uint16_t used_slots(uint16_t head, uint16_t tail, uint16_t cap) {
  uint16_t unwrapped = (uint16_t)(head < tail ? head + 2u * cap : head);
  return (uint16_t)(unwrapped - tail);
}

static uint16_t slot_at(uint16_t position, uint16_t cap) {
  return (uint16_t)(position < cap ? position : position - cap);
}

static uint16_t next_position(uint16_t position, uint16_t cap) {
  return (uint16_t)(position + 1u == 2u * cap ? 0 : position + 1u);
}

static void park(panio_waiter_t *waiter, const panio_ctx_t *ctx) {
  waiter->rt = ctx->rt;
  waiter->parked = (uint8_t)(ctx->task_id + 1);
}

static void unpark(panio_waiter_t *waiter) {
  if (waiter->parked == 0) return;
  uint8_t parked = take_byte(&waiter->parked);
  if (parked != 0) panio_rt_wake_task(waiter->rt, (uint8_t)(parked - 1));
}

/* After parking, reserve and peek check again: the other core may have moved in between and missed
 * the parked task. Whichever side takes the parked id delivers the single wake. */
bool panio_channel_reserve(panio_channel_t *ch, uint16_t cap, const panio_ctx_t *ctx,
                           uint16_t *slot) {
  uint16_t head = ch->head;
  if (used_slots(head, ch->tail, cap) < cap) {
    *slot = slot_at(head, cap);
    return true;
  }
  if (ctx == NULL) return false;
  park(&ch->sender, ctx);
  if (used_slots(head, ch->tail, cap) < cap) unpark(&ch->sender);
  return false;
}

void panio_channel_publish(panio_channel_t *ch, uint16_t cap) {
  ch->head = next_position(ch->head, cap);
  unpark(&ch->receiver);
}

bool panio_channel_peek(panio_channel_t *ch, uint16_t cap, const panio_ctx_t *ctx, uint16_t *slot) {
  uint16_t tail = ch->tail;
  if (ch->head != tail) {
    *slot = slot_at(tail, cap);
    return true;
  }
  if (ctx == NULL) return false;
  park(&ch->receiver, ctx);
  if (ch->head != tail) unpark(&ch->receiver);
  return false;
}

void panio_channel_release(panio_channel_t *ch, uint16_t cap) {
  ch->tail = next_position(ch->tail, cap);
  unpark(&ch->sender);
}

/* Exact for the sender and the receiver: each owns one position, so only the other one can move. */
uint16_t panio_channel_len(panio_channel_t *ch, uint16_t cap) {
  uint16_t head = ch->head;
  return used_slots(head, ch->tail, cap);
}
