#include "mock_hal.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#define AVR_SRAM_BUDGET 512

static panio_rt_t rt;
static int failures;
static char trace[256];
static size_t trace_len;

#define CHECK(cond)                                                \
  do {                                                             \
    if (!(cond)) {                                                 \
      printf("FAIL %s:%d: %s\n", __func__, __LINE__, #cond);       \
      failures++;                                                  \
    }                                                              \
  } while (0)

#define CHECK_TRACE(expected)                                                              \
  do {                                                                                     \
    if (strcmp(trace, (expected)) != 0) {                                                  \
      printf("FAIL %s:%d: trace \"%s\" != \"%s\"\n", __func__, __LINE__, trace, expected); \
      failures++;                                                                          \
    }                                                                                      \
  } while (0)

static void tracef(const char *format, ...) {
  va_list args;
  va_start(args, format);
  int written = vsnprintf(&trace[trace_len], sizeof trace - trace_len, format, args);
  va_end(args);
  trace_len += (size_t)written;
  CHECK(trace_len < sizeof trace);
}

static void boot(uint32_t now_ms) {
  mock_reset(now_ms);
  trace_len = 0;
  trace[0] = '\0';
  panio_hal_init();
  panio_rt_init(&rt);
}

static void trace_time(void *tag) {
  tracef("%s@%lu ", (const char *)tag, (unsigned long)panio_hal_now_ms());
}

/* ---- async tasks ---- */

typedef struct {
  uint8_t state;
  char tag;
  uint8_t remaining;
  uint32_t delay_ms;
} blink_frame_t;

static panio_poll_t blink_poll(void *frame, const panio_ctx_t *ctx) {
  blink_frame_t *f = frame;
  switch (f->state) {
    case 0:
      while (f->remaining > 0) {
        f->remaining--;
        tracef("%c@%lu ", f->tag, (unsigned long)panio_hal_now_ms());
        panio_rt_sleep_ms(ctx->rt, ctx->task_id, f->delay_ms);
        f->state = 1;
        return PANIO_POLL_PENDING;
        case 1:;
      }
  }
  tracef("%c:done ", f->tag);
  return PANIO_POLL_READY;
}

static void test_concurrent_tasks(void) {
  boot(0);
  blink_frame_t a = {.tag = 'a', .remaining = 3, .delay_ms = 10};
  blink_frame_t b = {.tag = 'b', .remaining = 2, .delay_ms = 25};
  panio_rt_spawn(&rt, blink_poll, &a);
  panio_rt_spawn(&rt, blink_poll, &b);
  mock_run_for(&rt, 100);
  CHECK_TRACE("a@0 b@0 a@10 a@20 b@25 a:done b:done ");
  uint32_t deadline;
  CHECK(!panio_rt_next_deadline_ms(&rt, &deadline));
}

static void test_task_slots_are_reused(void) {
  boot(0);
  blink_frame_t frames[PANIO_MAX_TASKS] = {0};
  for (uint8_t i = 0; i < PANIO_MAX_TASKS; i++) {
    frames[i].tag = '.';
    CHECK(panio_rt_spawn(&rt, blink_poll, &frames[i]) == i);
  }
  CHECK(panio_rt_spawn(&rt, blink_poll, &frames[0]) == PANIO_TASK_NONE);
  while (panio_rt_step(&rt)) {
  }
  CHECK(panio_rt_spawn(&rt, blink_poll, &frames[0]) == 0);
}

static void test_empty_sleep_slot_returns_to_idle(void) {
  boot(0);
  panio_rt_sleep_ms(&rt, 0, 0);
  panio_rt_step(&rt);
  CHECK(!panio_rt_step(&rt));
  uint32_t deadline;
  CHECK(!panio_rt_next_deadline_ms(&rt, &deadline));
}

static panio_poll_t spin_poll(void *frame, const panio_ctx_t *ctx) {
  (void)frame;
  panio_rt_wake_task(ctx->rt, ctx->task_id);
  return PANIO_POLL_PENDING;
}

static void test_spinning_task_does_not_starve_timers(void) {
  boot(0);
  panio_rt_spawn(&rt, spin_poll, NULL);
  panio_rt_every(&rt, 10, trace_time, "t");
  for (uint8_t i = 0; i < 3; i++) {
    CHECK(panio_rt_step(&rt));
    mock_busy_ms(5);
  }
  CHECK_TRACE("t@10 ");
}

/* ---- every ---- */

static void slow_tick(void *user_ctx) {
  trace_time(user_ctx);
  mock_busy_ms(3);
}

static void count_tick(void *user_ctx) { ++*(uint32_t *)user_ctx; }

static void test_every_fires_without_drift(void) {
  boot(0);
  uint32_t ticks = 0;
  panio_rt_every(&rt, 10, slow_tick, "t");
  panio_rt_every(&rt, 1, count_tick, &ticks);
  mock_run_for(&rt, 45);
  CHECK_TRACE("t@10 t@20 t@30 t@40 ");
  CHECK(ticks == 45);
}

static void test_clock_wraparound(void) {
  boot(UINT32_MAX - 14);
  blink_frame_t a = {.tag = 'a', .remaining = 2, .delay_ms = 20};
  panio_rt_every(&rt, 10, trace_time, "t");
  panio_rt_spawn(&rt, blink_poll, &a);
  uint32_t deadline = 0;
  panio_rt_step(&rt);
  CHECK(panio_rt_next_deadline_ms(&rt, &deadline) && deadline == UINT32_MAX - 4);
  mock_run_for(&rt, 45);
  CHECK_TRACE("a@4294967281 t@4294967291 t@5 a@5 t@15 t@25 a:done ");
}

/* ---- on ---- */

static void trace_edge(const panio_isr_event_t *event, void *tag) {
  tracef("%s:%u=%u@%u ", (const char *)tag, event->id, event->arg0, event->arg1);
}

static void test_gpio_edge_reaches_listener(void) {
  boot(0);
  panio_hal_gpio_configure(15, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  panio_hal_gpio_watch_edge(15, PANIO_GPIO_EDGE_BOTH);
  panio_hal_gpio_watch_edge(16, PANIO_GPIO_EDGE_RISE);
  panio_rt_on_event(&rt, PANIO_EVENT_GPIO_EDGE, 15, trace_edge, "btn");
  mock_gpio_edge_at(7, 15, false);
  mock_gpio_edge_at(8, 16, true);
  mock_gpio_edge_at(30, 15, true);
  mock_run_for(&rt, 50);
  CHECK_TRACE("btn:15=0@7000 btn:15=1@30000 ");
}

static void test_edge_racing_with_sleep_is_not_lost(void) {
  boot(0);
  panio_hal_gpio_watch_edge(15, PANIO_GPIO_EDGE_BOTH);
  panio_rt_on_event(&rt, PANIO_EVENT_GPIO_EDGE, 15, trace_edge, "btn");
  mock_gpio_edge_before_sleep(15, true);
  mock_run_for(&rt, 50);
  CHECK_TRACE("btn:15=1@0 ");
}

/* ---- watch: state writes lowered to compare-and-set + dirty bit ---- */

enum { STATE_LED_ON, STATE_LEVEL };

static struct {
  bool led_on;
  uint8_t level;
} state;

static void set_led_on(bool value) {
  if (state.led_on == value) return;
  state.led_on = value;
  panio_rt_mark_dirty(&rt, STATE_LED_ON);
}

static void set_level(uint8_t value) {
  if (state.level == value) return;
  state.level = value;
  panio_rt_mark_dirty(&rt, STATE_LEVEL);
}

static void on_led(void *user_ctx) {
  (void)user_ctx;
  tracef("led=%d ", state.led_on);
  panio_hal_gpio_write(25, state.led_on);
}

static void on_level(void *user_ctx) {
  (void)user_ctx;
  tracef("level=%u ", state.level);
}

static void advance_state(void *user_ctx) {
  uint8_t *tick = user_ctx;
  ++*tick;
  trace_time("t");
  set_led_on(*tick >= 2);
  set_level(*tick / 3);
}

static void test_watch_fires_only_on_change(void) {
  boot(0);
  memset(&state, 0, sizeof state);
  uint8_t tick = 0;
  panio_rt_watch(&rt, STATE_LED_ON, on_led, NULL);
  panio_rt_watch(&rt, STATE_LEVEL, on_level, NULL);
  panio_rt_every(&rt, 10, advance_state, &tick);
  mock_run_for(&rt, 40);
  CHECK_TRACE("t@10 t@20 led=1 t@30 level=1 t@40 ");
  CHECK(mock.levels[25]);
}

/* ---- conditions ---- */

static bool was_bright;

/* What the compiler makes of `program.when(() => state.level >= 2, ...)`. */
static bool check_level(void) {
  bool is_bright = state.level >= 2;
  bool fired = is_bright && !was_bright;
  was_bright = is_bright;
  if (fired) trace_time("bright");
  return fired;
}

static void set_level_from(void *user_ctx) {
  uint8_t *levels = user_ctx;
  set_level(levels[panio_hal_now_ms() / 10]);
}

static void test_conditions_fire_when_they_become_true(void) {
  boot(0);
  memset(&state, 0, sizeof state);
  was_bright = false;
  uint8_t levels[] = {0, 1, 2, 3, 1, 2};
  panio_rt_watch(&rt, STATE_LEVEL, on_level, NULL);
  panio_rt_on_settled(&rt, check_level);
  panio_rt_every(&rt, 10, set_level_from, levels);
  mock_run_for(&rt, 50);
  /* Watchers see a change first. */
  CHECK_TRACE("level=1 level=2 bright@20 level=3 level=1 level=2 bright@50 ");
}

typedef struct {
  uint8_t state;
  bool in_time;
} until_frame_t;

static panio_poll_t until_poll(void *frame, const panio_ctx_t *ctx) {
  until_frame_t *f = frame;
  switch (f->state) {
    case 0:
      panio_rt_wait(ctx);
      f->state = 1;
      return PANIO_POLL_PENDING;
    case 1:
      if (!panio_rt_until(ctx, state.level >= 2)) return PANIO_POLL_PENDING;
      trace_time("met");
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 15);
      panio_rt_wait(ctx);
      f->state = 2;
      return PANIO_POLL_PENDING;
    case 2:
      if (!panio_rt_until_due(ctx, state.level >= 9, &f->in_time)) return PANIO_POLL_PENDING;
      trace_time(f->in_time ? "early" : "late");
      panio_rt_sleep_ms(ctx->rt, ctx->task_id, 100);
      panio_rt_wait(ctx);
      f->state = 3;
      return PANIO_POLL_PENDING;
    default:
      if (!panio_rt_until_due(ctx, state.level >= 3, &f->in_time)) return PANIO_POLL_PENDING;
      trace_time(f->in_time ? "early" : "late");
      return PANIO_POLL_READY;
  }
}

static void test_until_waits_for_a_condition_or_its_timeout(void) {
  boot(UINT32_MAX - 24);
  memset(&state, 0, sizeof state);
  until_frame_t frame = {0};
  panio_rt_spawn(&rt, until_poll, &frame);
  uint32_t deadline_ms;
  mock_run_for(&rt, 5);
  CHECK(!panio_rt_next_deadline_ms(&rt, &deadline_ms));
  set_level(2);
  mock_run_for(&rt, 30);
  set_level(3);
  mock_run_for(&rt, 5);
  CHECK_TRACE("met@4294967276 late@4294967291 early@10 ");
  CHECK(!panio_rt_next_deadline_ms(&rt, &deadline_ms));
}

/* Waits for a level, logs it and sets another one. */
typedef struct {
  uint8_t state;
  uint8_t level;
  uint8_t next;
  uint32_t limit_ms;
} level_frame_t;

static panio_poll_t level_poll(void *frame, const panio_ctx_t *ctx) {
  level_frame_t *f = frame;
  bool in_time;
  if (f->state == 0) {
    panio_rt_sleep_ms(ctx->rt, ctx->task_id, f->limit_ms);
    panio_rt_wait(ctx);
    f->state = 1;
    return PANIO_POLL_PENDING;
  }
  if (!panio_rt_until_due(ctx, state.level == f->level, &in_time)) return PANIO_POLL_PENDING;
  tracef("%u:%s ", f->level, in_time ? "met" : "late");
  if (in_time) set_level(f->next);
  return PANIO_POLL_READY;
}

static void clear_level(void *user_ctx) {
  (void)user_ctx;
  if (state.level == 5) set_level(0);
}

static void raise_level(void *user_ctx) {
  (void)user_ctx;
  set_level(5);
}

static void test_conditions_only_see_settled_state(void) {
  boot(0);
  memset(&state, 0, sizeof state);
  level_frame_t first = {.level = 0, .next = 5, .limit_ms = 100};
  level_frame_t second = {.level = 5, .limit_ms = 10};
  panio_rt_watch(&rt, STATE_LEVEL, clear_level, NULL);
  panio_rt_every(&rt, 10, raise_level, NULL);
  panio_rt_spawn(&rt, level_poll, &first);
  panio_rt_spawn(&rt, level_poll, &second);
  mock_run_for(&rt, 15);
  /* The watcher clears level 5 before the second task sees it, also when its time is up. */
  CHECK_TRACE("0:met 5:late ");
}

static void test_alarm_that_fires_before_sleep_is_not_lost(void) {
  boot(0);
  blink_frame_t frame = {.tag = 'a', .remaining = 1, .delay_ms = 5};
  panio_rt_spawn(&rt, blink_poll, &frame);
  mock_lose_next_alarm();
  mock_run_for(&rt, 50);
  CHECK_TRACE("a@0 a:done ");
}

static panio_poll_t eager_poll(void *frame, const panio_ctx_t *ctx) {
  uint16_t *rounds = frame;
  if (*rounds > 0) panio_rt_until(ctx, true);
  ++*rounds;
  panio_rt_wait(ctx);
  return PANIO_POLL_PENDING;
}

/* Two tasks that wake each other more often than one step allows; level is 5 for a moment. */
static uint8_t partners[2];
static uint16_t turns;

static panio_poll_t ping_poll(void *frame, const panio_ctx_t *ctx) {
  uint16_t *limit = frame;
  if (turns == *limit) return PANIO_POLL_READY;
  state.level = ++turns == *limit / 2 ? 5 : 0;
  panio_rt_wake_task(ctx->rt, partners[ctx->task_id == partners[0]]);
  return PANIO_POLL_PENDING;
}

static uint16_t turns_at_check;

static bool note_check(void) {
  if (turns_at_check == 0) turns_at_check = turns;
  return false;
}

static void test_conditions_wait_for_tasks_but_not_forever(void) {
  boot(0);
  memset(&state, 0, sizeof state);
  turns = 0;
  uint16_t limit = 40 * PANIO_MAX_TASKS;
  level_frame_t waiter = {.level = 5, .limit_ms = 10};
  panio_rt_spawn(&rt, level_poll, &waiter);
  for (uint8_t i = 0; i < 2; i++) partners[i] = panio_rt_spawn(&rt, ping_poll, &limit);
  mock_run_for(&rt, 20);
  CHECK_TRACE("5:late ");
  boot(0);
  uint16_t endless = UINT16_MAX;
  turns = turns_at_check = 0;
  panio_rt_on_settled(&rt, note_check);
  for (uint8_t i = 0; i < 2; i++) partners[i] = panio_rt_spawn(&rt, ping_poll, &endless);
  for (uint16_t i = 0; i < 300; i++) panio_rt_step(&rt);
  CHECK(turns_at_check > 100 * PANIO_MAX_TASKS);
}

static void test_met_conditions_take_turns(void) {
  boot(0);
  uint16_t rounds[3] = {0};
  for (uint8_t i = 0; i < 3; i++) panio_rt_spawn(&rt, eager_poll, &rounds[i]);
  for (uint8_t i = 0; i < 30; i++) CHECK(panio_rt_step(&rt));
  CHECK(rounds[0] == 11 && rounds[1] == 11 && rounds[2] == 11);
}

static uint8_t next_fair_handler;
static uint16_t fair_handlers[2];

static bool check_fair_handlers(void) {
  if (next_fair_handler == 0) {
    fair_handlers[0]++;
    next_fair_handler = 1;
    return true;
  }
  if (next_fair_handler <= 1) {
    fair_handlers[1]++;
    next_fair_handler = 2;
    return true;
  }
  next_fair_handler = 0;
  return false;
}

static void test_handlers_and_waiters_take_turns(void) {
  boot(0);
  next_fair_handler = 0;
  fair_handlers[0] = fair_handlers[1] = 0;
  uint16_t waiters[2] = {0};
  panio_rt_on_settled(&rt, check_fair_handlers);
  for (uint8_t i = 0; i < 2; i++) panio_rt_spawn(&rt, eager_poll, &waiters[i]);
  for (uint8_t i = 0; i < 20; i++) CHECK(panio_rt_step(&rt));
  CHECK(fair_handlers[0] == 5 && fair_handlers[1] == 5);
  CHECK(waiters[0] == 6 && waiters[1] == 6);
}

static void test_met_conditions_do_not_starve_timers(void) {
  boot(0);
  uint16_t rounds = 0;
  panio_rt_spawn(&rt, eager_poll, &rounds);
  panio_rt_every(&rt, 10, trace_time, "t");
  for (uint8_t i = 0; i < 25; i++) {
    CHECK(panio_rt_step(&rt));
    mock.now_ms++;
  }
  CHECK(rounds == 25 + 1);
  CHECK_TRACE("t@10 t@20 ");
}

/* ---- HAL completions ---- */

typedef struct {
  uint8_t state;
  uint8_t reg;
  uint8_t value;
  panio_err_t err;
  uint16_t sample;
} sensor_frame_t;

static panio_poll_t sensor_poll(void *frame, const panio_ctx_t *ctx) {
  sensor_frame_t *f = frame;
  switch (f->state) {
    case 0:
      f->reg = 0xD0;
      f->state = 1;
      panio_hal_i2c_write_read_async(0, 0x76, &f->reg, 1, &f->value, 1, ctx->task_id, &f->err);
      return PANIO_POLL_PENDING;
    case 1:
      tracef("i2c=%d/%x@%lu ", (int)f->err, f->value, (unsigned long)panio_hal_now_ms());
      f->state = 2;
      panio_hal_adc_read_async(26, ctx->task_id, &f->sample);
      return PANIO_POLL_PENDING;
    default:
      tracef("adc=%u@%lu ", f->sample, (unsigned long)panio_hal_now_ms());
      panio_hal_uart_log("done");
      return PANIO_POLL_READY;
  }
}

static void test_async_hal_completion_wakes_task(void) {
  boot(0);
  mock.i2c_reply[0] = 0x60;
  mock.i2c_result = PANIO_ERR_NACK;
  mock.adc[26] = 1234;
  sensor_frame_t sensor = {0};
  panio_rt_spawn(&rt, sensor_poll, &sensor);
  mock_run_for(&rt, 10);
  CHECK_TRACE("i2c=1/60@1 adc=1234@2 ");
  CHECK(mock.i2c_addr == 0x76 && mock.i2c_tx.len == 1 && mock.i2c_tx.bytes[0] == 0xD0);
  CHECK(mock.log.len == 4 && memcmp(mock.log.bytes, "done", 4) == 0);
}

static void test_edge_storm_does_not_drop_task_wakes(void) {
  boot(0);
  panio_hal_gpio_watch_edge(15, PANIO_GPIO_EDGE_BOTH);
  sensor_frame_t sensor = {0};
  panio_rt_spawn(&rt, sensor_poll, &sensor);
  panio_rt_step(&rt);
  for (uint16_t i = 0; i < PANIO_ISR_RING_CAP * 2; i++) mock_gpio_edge(15, i % 2 == 0);
  mock_busy_ms(1);
  mock_run_for(&rt, 10);
  CHECK(sensor.state == 2);
  CHECK(mock.log.len == 4);
}

/* ---- Channel<u16, 3> ---- */

PANIO_CHANNEL_DECL(samples, uint16_t, 3);

typedef struct {
  uint16_t next;
  uint16_t count;
  samples_t *channel;
} pipe_frame_t;

static panio_poll_t producer_poll(void *frame, const panio_ctx_t *ctx) {
  pipe_frame_t *f = frame;
  while (f->next < f->count) {
    if (!samples_try_send(f->channel, ctx, f->next)) return PANIO_POLL_PENDING;
    f->next++;
  }
  return PANIO_POLL_READY;
}

static panio_poll_t slow_consumer_poll(void *frame, const panio_ctx_t *ctx) {
  pipe_frame_t *f = frame;
  uint16_t value;
  if (!samples_try_recv(f->channel, ctx, &value)) return PANIO_POLL_PENDING;
  tracef("%u@%lu ", value, (unsigned long)panio_hal_now_ms());
  panio_rt_sleep_ms(ctx->rt, ctx->task_id, 5);
  return PANIO_POLL_PENDING;
}

static void test_channel_blocks_and_wakes_both_ends(void) {
  boot(0);
  static samples_t channel;
  pipe_frame_t producer = {.channel = &channel, .count = 6};
  pipe_frame_t consumer = {.channel = &channel};
  panio_rt_spawn(&rt, slow_consumer_poll, &consumer);
  panio_rt_spawn(&rt, producer_poll, &producer);
  mock_run_for(&rt, 4);
  CHECK(producer.next == 4);
  mock_run_for(&rt, 40);
  CHECK_TRACE("0@0 1@5 2@10 3@15 4@20 5@25 ");
  CHECK(samples_try_send(&channel, NULL, 6));
  mock_run_for(&rt, 1);
  CHECK(strstr(trace, "6@44 ") != NULL);
}

static void test_channel_len_counts_queued_items(void) {
  uint16_t value;
  for (uint8_t offset = 0; offset < 6; offset++) {
    samples_t channel = {0};
    for (uint8_t i = 0; i < offset; i++) {
      CHECK(samples_try_send(&channel, NULL, i) && samples_try_recv(&channel, NULL, &value));
    }
    for (uint16_t queued = 0; queued < 3; queued++) {
      CHECK(samples_len(&channel) == queued);
      CHECK(samples_try_send(&channel, NULL, queued));
    }
    for (uint16_t queued = 3; queued > 0; queued--) {
      CHECK(samples_len(&channel) == queued);
      CHECK(samples_try_recv(&channel, NULL, &value));
    }
    CHECK(samples_len(&channel) == 0);
  }
}

/* ---- Reset ---- */

static void fault(void *user_ctx) {
  trace_time(user_ctx);
  panio_hal_uart_log("index 9");
  panio_hal_reset();
}

static void test_reset_ends_the_run(void) {
  boot(0);
  jmp_buf caught;
  mock.reset_jmp = &caught;
  panio_rt_every(&rt, 10, fault, "fault");
  panio_rt_every(&rt, 10, trace_time, "after");
  if (setjmp(caught) == 0) mock_run_for(&rt, 50);
  CHECK(mock.reset);
  CHECK_TRACE("fault@10 ");
  CHECK(mock.log.len == 7 && memcmp(mock.log.bytes, "index 9", 7) == 0);
  boot(0);
  CHECK(!mock.reset && mock.reset_jmp == NULL);
}

/* ---- Wi-Fi ---- */

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
typedef struct {
  uint8_t state;
  panio_wifi_err_t err;
  uint16_t status;
  uint16_t len;
  char rx[8];
} fetch_frame_t;

static panio_poll_t fetch_poll(void *frame, const panio_ctx_t *ctx) {
  fetch_frame_t *f = frame;
  switch (f->state) {
    case 0:
      f->state = 1;
      panio_hal_wifi_connect_async("home", "secret", ctx->task_id, &f->err);
      return PANIO_POLL_PENDING;
    case 1:
      tracef("join=%d/%s/%d ", (int)f->err, panio_hal_wifi_ip(), panio_hal_wifi_rssi());
      f->state = 2;
      panio_hal_wifi_http_async(PANIO_HTTP_POST, "http://api.local/v1", "{}", "application/json",
                                f->rx, sizeof f->rx, &f->status, &f->len, ctx->task_id, &f->err);
      return PANIO_POLL_PENDING;
    default:
      tracef("http=%d/%u/%u/%s ", (int)f->err, f->status, f->len, f->rx);
      return PANIO_POLL_READY;
  }
}

static void test_wifi_link_and_http(void) {
  boot(0);
  mock.wifi.http_body = "created";
  mock.wifi.http_status = 201;
  fetch_frame_t fetch = {0};
  panio_rt_on_event(&rt, PANIO_EVENT_WIFI, 0, trace_edge, "link");
  panio_rt_spawn(&rt, fetch_poll, &fetch);
  mock_run_for(&rt, 10);
  CHECK(strcmp(mock.wifi.ssid, "home") == 0 && strcmp(mock.wifi.password, "secret") == 0);
  CHECK(mock.wifi.method == PANIO_HTTP_POST && strcmp(mock.wifi.url, "http://api.local/v1") == 0);
  CHECK(strcmp(mock.wifi.body, "{}") == 0);
  CHECK(strcmp(mock.wifi.content_type, "application/json") == 0);
  panio_hal_wifi_disconnect();
  mock_run_for(&rt, 10);
  CHECK_TRACE("link:0=1@0 join=0/192.168.4.2/-50 http=0/201/7/created link:0=0@0 ");
}

static void test_wifi_errors_reach_the_task(void) {
  boot(0);
  mock.wifi.connect_result = PANIO_WIFI_AUTH_FAILED;
  fetch_frame_t rejected = {0};
  panio_rt_spawn(&rt, fetch_poll, &rejected);
  panio_rt_step(&rt);
  panio_wifi_err_t untouched = PANIO_WIFI_OK;
  CHECK(panio_hal_wifi_connect_async("home", "", 1, &untouched) == PANIO_ERR_BUSY);
  mock_run_for(&rt, 10);
  CHECK_TRACE("join=1/0.0.0.0/0 http=4/0/0/ ");

  boot(0);
  mock.wifi.http_body = "too long";
  fetch_frame_t cut = {0};
  panio_rt_spawn(&rt, fetch_poll, &cut);
  mock_run_for(&rt, 10);
  CHECK_TRACE("join=0/192.168.4.2/-50 http=8/200/7/too lon ");
}
#endif

/* ---- BLE ---- */

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
enum { CHAR_TEMP, CHAR_LED };

static const panio_ble_char_def_t ble_chars[] = {
    {"181a", "2a6e", PANIO_BLE_PROP_READ | PANIO_BLE_PROP_NOTIFY, 4},
    {"181a", "ff01", PANIO_BLE_PROP_READ | PANIO_BLE_PROP_WRITE, 1},
};

typedef struct {
  bool started;
  panio_ble_err_t err;
} advertise_frame_t;

static panio_poll_t advertise_poll(void *frame, const panio_ctx_t *ctx) {
  advertise_frame_t *f = frame;
  if (!f->started) {
    f->started = true;
    panio_hal_ble_start_adv_async(ctx->task_id, &f->err);
    return PANIO_POLL_PENDING;
  }
  tracef("adv=%d ", (int)f->err);
  return PANIO_POLL_READY;
}

static void trace_led_write(const panio_isr_event_t *event, void *user_ctx) {
  (void)user_ctx;
  uint8_t value = 0;
  uint16_t len = panio_hal_ble_char_read(event->id, &value, sizeof value);
  tracef("led=%u len=%u/%u ", value, len, event->arg0);
}

static void test_ble_advertises_and_exchanges_values(void) {
  boot(0);
  panio_hal_ble_configure("panio", ble_chars, 2);
  advertise_frame_t advertise = {0};
  panio_rt_on_event(&rt, PANIO_EVENT_BLE, 0, trace_edge, "link");
  panio_rt_on_event(&rt, PANIO_EVENT_BLE_WRITE, CHAR_LED, trace_led_write, NULL);
  panio_rt_spawn(&rt, advertise_poll, &advertise);
  mock_run_for(&rt, 5);
  CHECK(mock.ble.advertising);

  const uint8_t reading[] = {1, 2, 3, 4, 5};
  panio_hal_ble_char_write(CHAR_TEMP, reading, sizeof reading, true);
  mock_ble_link(true);
  mock_ble_write(CHAR_LED, &(uint8_t){1}, 1);
  mock_run_for(&rt, 5);
  panio_hal_ble_char_write(CHAR_TEMP, reading, 4, true);
  panio_hal_ble_char_write(CHAR_TEMP, reading, 4, false);
  CHECK(mock.ble.chars[CHAR_TEMP].notified == 1);
  uint8_t stored[8];
  CHECK(panio_hal_ble_char_read(CHAR_TEMP, stored, sizeof stored) == 4);
  CHECK(memcmp(stored, reading, 4) == 0);

  mock_ble_link(false);
  panio_hal_ble_stop_adv();
  mock_run_for(&rt, 5);
  CHECK(!mock.ble.advertising && !panio_hal_ble_is_connected());
  CHECK_TRACE("adv=0 link:0=1@0 led=1 len=1/1 link:0=0@0 ");
}
#endif

/* ---- dual-core ---- */

#if PANIO_CORES > 1
#define STREAM_LEN 50000

/* ESP32 workers can post to an executor running on the other CPU. */
static void post_edges(void) {
  mock_core = 0;
  for (uint16_t i = 0; i < STREAM_LEN; i++) {
    panio_isr_event_t edge = {.type = PANIO_EVENT_GPIO_EDGE, .id = 5, .arg0 = i};
    while (!panio_rt_isr_push(edge)) {}
  }
}

static void check_edge(const panio_isr_event_t *event, void *ctx) {
  uint16_t *received = ctx;
  CHECK(event->arg0 == *received);
  ++*received;
}

static void test_worker_events_cross_cores_in_order(void) {
  boot(0);
  uint16_t received;
  panio_rt_on_event(&rt, PANIO_EVENT_GPIO_EDGE, 5, check_edge, &received);
  for (int pass = 0; pass < 16; pass++) {
    received = 0;
    panio_hal_core1_launch(post_edges);
    while (received < STREAM_LEN) panio_rt_step(&rt);
    mock_core1_join();
    CHECK(received == STREAM_LEN);
  }
}

/* Capacity 1: every item needs a wake from the other core, so a single lost one hangs the stream. */
PANIO_CHANNEL_DECL(handoff, uint16_t, 1);

static panio_rt_t rt1;
static handoff_t stream;
static uint16_t stream_sent;
static uint16_t stream_received;

static void test_dirty_bit_crosses_cores(void) {
  boot(0);
  mock_core = 1;
  panio_rt_init(&rt1);
  panio_rt_watch(&rt1, STATE_LEVEL, trace_time, "core1");
  panio_hal_gpio_watch_edge(3, PANIO_GPIO_EDGE_RISE);
  panio_rt_on_event(&rt1, PANIO_EVENT_GPIO_EDGE, 3, trace_edge, "core1");
  mock_gpio_edge(3, true);
  mock_core = 0;
  mock_notified[1] = 0;
  panio_rt_mark_dirty(&rt1, STATE_LEVEL);
  CHECK(mock_notified[1] == 1);
  CHECK(!panio_rt_step(&rt));
  mock_core = 1;
  CHECK(panio_rt_step(&rt1));
  panio_rt_mark_dirty(&rt1, STATE_LED_ON);
  CHECK(mock_notified[1] == 1);
  mock_core = 0;
  CHECK_TRACE("core1:3=1@0 core1@0 ");
}

static panio_poll_t stream_send_poll(void *frame, const panio_ctx_t *ctx) {
  (void)frame;
  while (stream_sent < STREAM_LEN) {
    if (!handoff_try_send(&stream, ctx, stream_sent)) return PANIO_POLL_PENDING;
    stream_sent++;
  }
  return PANIO_POLL_READY;
}

static panio_poll_t stream_recv_poll(void *frame, const panio_ctx_t *ctx) {
  bool *in_order = frame;
  uint16_t value;
  while (stream_received < STREAM_LEN) {
    if (!handoff_try_recv(&stream, ctx, &value)) return PANIO_POLL_PENDING;
    *in_order = *in_order && value == stream_received;
    stream_received++;
  }
  return PANIO_POLL_READY;
}

static bool stream_in_order = true;

static void core1_entry(void) {
  panio_rt_init(&rt1);
  panio_rt_spawn(&rt1, stream_recv_poll, &stream_in_order);
  while (stream_received < STREAM_LEN) panio_rt_step(&rt1);
}

static void test_channel_streams_across_cores(void) {
  boot(0);
  panio_hal_core1_launch(core1_entry);
  panio_rt_spawn(&rt, stream_send_poll, NULL);
  while (stream_sent < STREAM_LEN) panio_rt_step(&rt);
  mock_core1_join();
  CHECK(stream_in_order);
}

static samples_t shared;
static bool drained_in_order = true;

/* A nonzero length promises the receiver an item, a length below N promises the sender a slot. */
static void drain_shared(void) {
  uint16_t value = 0;
  for (uint16_t received = 0; received < STREAM_LEN;) {
    uint16_t len = samples_len(&shared);
    if (len == 0) continue;
    bool taken = len <= 3 && samples_try_recv(&shared, NULL, &value);
    drained_in_order = drained_in_order && taken && value == received;
    received++;
  }
}

static void test_channel_len_is_exact_at_both_ends_across_cores(void) {
  boot(0);
  bool filled = true;
  panio_hal_core1_launch(drain_shared);
  for (uint16_t sent = 0; sent < STREAM_LEN;) {
    uint16_t len = samples_len(&shared);
    if (len == 3) continue;
    filled = filled && len < 3 && samples_try_send(&shared, NULL, sent);
    sent++;
  }
  mock_core1_join();
  CHECK(filled && drained_in_order);
  CHECK(samples_len(&shared) == 0);
}
#endif

/* AVR has 2-byte pointers and no padding, so shrinking the pointers gives an upper bound there. */
static size_t avr_size_bound(void) {
  size_t handlers = PANIO_MAX_TASKS + PANIO_MAX_WATCHERS + PANIO_MAX_EVENTS + PANIO_MAX_TIMERS;
  return sizeof(panio_rt_t) - handlers * 2 * (sizeof(void *) - 2);
}

static void test_fits_avr_sram(void) {
  printf("sizeof(panio_rt_t)=%u avr<=%u\n", (unsigned)sizeof(panio_rt_t),
         (unsigned)avr_size_bound());
#ifdef PANIO_AVR_SIZED
  CHECK(avr_size_bound() < AVR_SRAM_BUDGET);
#endif
}

#define RUN(test)                                    \
  do {                                               \
    int before = failures;                           \
    test_##test();                                   \
    if (failures == before) printf("ok %s\n", #test); \
  } while (0)

int main(void) {
  RUN(concurrent_tasks);
  RUN(task_slots_are_reused);
  RUN(empty_sleep_slot_returns_to_idle);
  RUN(spinning_task_does_not_starve_timers);
  RUN(every_fires_without_drift);
  RUN(clock_wraparound);
  RUN(gpio_edge_reaches_listener);
  RUN(edge_racing_with_sleep_is_not_lost);
  RUN(watch_fires_only_on_change);
  RUN(conditions_fire_when_they_become_true);
  RUN(until_waits_for_a_condition_or_its_timeout);
  RUN(conditions_only_see_settled_state);
  RUN(conditions_wait_for_tasks_but_not_forever);
  RUN(met_conditions_take_turns);
  RUN(handlers_and_waiters_take_turns);
  RUN(met_conditions_do_not_starve_timers);
  RUN(alarm_that_fires_before_sleep_is_not_lost);
  RUN(async_hal_completion_wakes_task);
  RUN(edge_storm_does_not_drop_task_wakes);
  RUN(channel_blocks_and_wakes_both_ends);
  RUN(channel_len_counts_queued_items);
  RUN(reset_ends_the_run);
#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI
  RUN(wifi_link_and_http);
  RUN(wifi_errors_reach_the_task);
#endif
#if defined(PANIO_USE_BLE) && PANIO_USE_BLE
  RUN(ble_advertises_and_exchanges_values);
#endif
#if PANIO_CORES > 1
  RUN(worker_events_cross_cores_in_order);
  RUN(dirty_bit_crosses_cores);
  RUN(channel_streams_across_cores);
  RUN(channel_len_is_exact_at_both_ends_across_cores);
#endif
  RUN(fits_avr_sram);
  printf("%s cores=%d\n", failures == 0 ? "PASS" : "FAILED", PANIO_CORES);
  return failures == 0 ? 0 : 1;
}
