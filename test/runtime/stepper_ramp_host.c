#include "panio_stepper_ramp.h"

#include <assert.h>
#include <stddef.h>
#include <stdio.h>

static void check_idle(panio_stepper_ramp_t *ramp) {
  assert(ramp->phase == PANIO_STEPPER_IDLE && ramp->dir == 0);
  assert(ramp->remaining == 0 && !ramp->stopping);
  assert(panio_stepper_ramp_first_delay_us(ramp) == 0);
  uint32_t next = 1;
  assert(!panio_stepper_ramp_step(ramp, &next) && next == 0);
}

static void check_nulls(void) {
  panio_stepper_ramp_init(NULL);
  assert(!panio_stepper_ramp_plan(NULL, 1, 100, 1));
  panio_stepper_ramp_abort(NULL);
  panio_stepper_ramp_stop_smooth(NULL);
  assert(panio_stepper_ramp_first_delay_us(NULL) == 0);
  uint32_t next = 1;
  assert(!panio_stepper_ramp_step(NULL, &next) && next == 0);
  assert(!panio_stepper_ramp_step(NULL, NULL));

  panio_stepper_ramp_t ramp;
  panio_stepper_ramp_init(&ramp);
  assert(panio_stepper_ramp_plan(&ramp, 2, 600, 800));
  assert(panio_stepper_ramp_step(&ramp, NULL) && ramp.position == 1);
  assert(panio_stepper_ramp_step(&ramp, NULL) && ramp.position == 2);
  assert(!panio_stepper_ramp_step(&ramp, NULL));
  check_idle(&ramp);
}

static void check_inputs(void) {
  panio_stepper_ramp_t ramp;
  panio_stepper_ramp_init(&ramp);
  check_idle(&ramp);
  assert(!panio_stepper_ramp_plan(&ramp, 1, 0, 0));
  assert(!panio_stepper_ramp_plan(&ramp, 1, 100001, 1));
  assert(panio_stepper_ramp_plan(&ramp, 5, 1, 0));
  assert(panio_stepper_ramp_first_delay_us(&ramp) == 1000000);
  uint32_t next;
  assert(panio_stepper_ramp_step(&ramp, &next) && next == 1000000);
  assert(panio_stepper_ramp_plan(&ramp, 0, 100, 1));
  check_idle(&ramp);
  assert(ramp.position == 1 && ramp.steps_done == 0);
}

typedef struct {
  int32_t delta;
  uint32_t speed, accel, accel_steps, min_us, first_us;
} move_t;

static void check_interval(const panio_stepper_ramp_t *ramp, uint32_t *history, uint32_t prev) {
  uint32_t delay = ramp->cur_delay_us;
  assert(delay >= ramp->min_delay_us && delay <= ramp->max_delay_us);
  if (ramp->steps_done < ramp->accel_steps) {
    assert(ramp->phase == PANIO_STEPPER_ACCEL && delay <= prev);
    history[ramp->steps_done] = delay;
  } else if (ramp->steps_done < ramp->decel_start) {
    assert(ramp->phase == PANIO_STEPPER_CRUISE && delay <= prev);
    if (!ramp->triangular) assert(delay == ramp->min_delay_us);
  } else {
    assert(ramp->phase == PANIO_STEPPER_DECEL && delay >= prev);
    assert(delay == history[ramp->remaining - 1]);
  }
}

static uint64_t check_move(move_t move) {
  panio_stepper_ramp_t ramp;
  panio_stepper_ramp_init(&ramp);
  assert(panio_stepper_ramp_plan(&ramp, move.delta, move.speed, move.accel));
  uint32_t count = (uint32_t)(move.delta < 0 ? -(int64_t)move.delta : move.delta);
  assert(ramp.accel_steps == move.accel_steps && ramp.decel_start == count - move.accel_steps);
  assert(ramp.min_delay_us == move.min_us);
  uint32_t history[5000];
  assert(move.accel_steps <= sizeof history / sizeof history[0]);
  uint32_t delay = panio_stepper_ramp_first_delay_us(&ramp);
  if (count) assert(delay == move.first_us && ramp.max_delay_us == delay);
  uint32_t prev = 1000000;
  uint64_t elapsed = 0;
  int32_t dir = move.delta < 0 ? -1 : 1;
  for (uint32_t i = 0; i < count; ++i) {
    assert(ramp.dir == dir && delay == ramp.cur_delay_us);
    check_interval(&ramp, history, prev);
    elapsed += delay;
    prev = delay;
    assert(panio_stepper_ramp_step(&ramp, &delay));
    assert(ramp.steps_done == i + 1 && ramp.remaining == count - i - 1);
    assert(ramp.position == dir * (int32_t)(i + 1));
  }
  assert(delay == 0);
  check_idle(&ramp);
  assert(ramp.position == move.delta && ramp.steps_done == count);
  return elapsed;
}

static void check_profiles(void) {
  const int32_t deltas[] = {0, 1, -1, 2, -2, 3, 10, -10, 200, 10000, -10000};
  const uint32_t accel_steps[] = {0, 0, 0, 1, 1, 1, 5, 5, 100, 225, 225};
  for (size_t i = 0; i < sizeof deltas / sizeof deltas[0]; ++i) {
    check_move((move_t){deltas[i], 600, 0, 0, 1667, 1667});
    uint32_t first = accel_steps[i] ? 50000 : 1667;
    check_move((move_t){deltas[i], 600, 800, accel_steps[i], 1667, first});
  }
  check_move((move_t){11, 1, 1, 1, 1000000, 1000000});
  check_move((move_t){13, 100000, UINT32_MAX, 1, 10, 22});
  check_move((move_t){-451, 600, 800, 225, 1667, 50000});
}

static void check_time(move_t move, uint64_t expected_us) {
  uint64_t elapsed = check_move(move);
  uint64_t error = elapsed > expected_us ? elapsed - expected_us : expected_us - elapsed;
  assert(error * 50 < expected_us);
}

static void check_physics(void) {
  /* Triangle: 2 sqrt(N/a). Trapezoid: two ramps of v/a and (N - v^2/a)/v cruise. */
  check_time((move_t){3, 600, 800, 1, 1667, 50000}, 122474);
  check_time((move_t){10, 1000, 1000, 5, 1000, 44721}, 200000);
  check_time((move_t){200, 800, 800, 100, 1250, 50000}, 1000000);
  check_time((move_t){10000, 100000, 1000000, 5000, 10, 1414}, 200000);
  check_time((move_t){-10000, 2000, 1000, 2000, 500, 44721}, 7000000);
  /* At a=1 the first and last intervals are capped at one second each. */
  check_time((move_t){101, 100000, 1, 50, 10, 1000000}, 20099751 - 2 * 414214);
}

static void check_apex(panio_stepper_ramp_t *ramp, uint32_t prev, uint32_t apex) {
  assert(ramp->phase == PANIO_STEPPER_ACCEL && ramp->cur_delay_us == prev);
  uint32_t delay;
  assert(panio_stepper_ramp_step(ramp, &delay));
  assert(ramp->phase == PANIO_STEPPER_CRUISE && delay == apex);
  assert(delay > ramp->min_delay_us && delay <= prev);
  assert(panio_stepper_ramp_step(ramp, &delay));
  assert(ramp->phase == PANIO_STEPPER_DECEL && delay == prev);
}

static void check_odd_triangles(void) {
  panio_stepper_ramp_t ramp;
  panio_stepper_ramp_init(&ramp);
  assert(panio_stepper_ramp_plan(&ramp, 3, 600, 800));
  check_apex(&ramp, 50000, 20711);

  assert(panio_stepper_ramp_plan(&ramp, 101, 100000, 1));
  for (int i = 0; i < 49; ++i) assert(panio_stepper_ramp_step(&ramp, NULL));
  check_apex(&ramp, 100505, 99505);

  assert(panio_stepper_ramp_plan(&ramp, INT32_MAX, 100000, 1));
  /* Skip a billion pulses to the final acceleration interval, rounded to 22 us. */
  ramp.steps_done = INT32_MAX / 2u - 1u;
  ramp.position = (int32_t)ramp.steps_done;
  ramp.remaining -= ramp.steps_done;
  ramp.cur_delay_us = 22;
  check_apex(&ramp, 22, 22);
}

static void check_stop(uint32_t after, uint32_t braking, uint8_t phase) {
  panio_stepper_ramp_t ramp;
  panio_stepper_ramp_init(&ramp);
  assert(panio_stepper_ramp_plan(&ramp, -2000, 600, 800));
  uint32_t delay = panio_stepper_ramp_first_delay_us(&ramp);
  uint32_t history[225];
  for (uint32_t i = 0; i < after; ++i) {
    if (i < braking) history[i] = delay;
    assert(panio_stepper_ramp_step(&ramp, &delay));
  }
  assert(ramp.phase == phase);
  panio_stepper_ramp_stop_smooth(&ramp);
  assert(ramp.remaining == braking && ramp.decel_start == after);
  delay = ramp.cur_delay_us;
  for (uint32_t i = braking; i; --i) {
    assert(ramp.stopping && ramp.phase == PANIO_STEPPER_DECEL);
    assert(delay == history[i - 1]);
    panio_stepper_ramp_stop_smooth(&ramp);
    uint32_t prev = delay;
    assert(panio_stepper_ramp_step(&ramp, &delay));
    assert(i == 1 || delay >= prev);
  }
  assert(delay == 0);
  check_idle(&ramp);
  assert(ramp.position == -(int32_t)(after + braking) && ramp.steps_done == after + braking);
}

static void check_halts(void) {
  panio_stepper_ramp_t ramp;
  panio_stepper_ramp_init(&ramp);
  panio_stepper_ramp_stop_smooth(&ramp);
  check_idle(&ramp);
  assert(panio_stepper_ramp_plan(&ramp, 100, 600, 800));
  panio_stepper_ramp_stop_smooth(&ramp);
  check_idle(&ramp);
  assert(panio_stepper_ramp_plan(&ramp, 100, 600, 0));
  uint32_t next;
  assert(panio_stepper_ramp_step(&ramp, &next));
  panio_stepper_ramp_stop_smooth(&ramp);
  check_idle(&ramp);
  assert(ramp.position == 1);
  assert(panio_stepper_ramp_plan(&ramp, -10, 600, 800));
  for (int i = 0; i < 6; ++i) assert(panio_stepper_ramp_step(&ramp, &next));
  panio_stepper_ramp_stop_smooth(&ramp);
  assert(ramp.remaining == 4 && !ramp.stopping && ramp.cur_delay_us == next);
  panio_stepper_ramp_abort(&ramp);
  check_idle(&ramp);
  assert(ramp.position == -5 && ramp.steps_done == 6);
}

static void check_limits(void) {
  panio_stepper_ramp_t ramp;
  panio_stepper_ramp_init(&ramp);
  assert(panio_stepper_ramp_plan(&ramp, INT32_MIN, 100000, 1));
  assert(ramp.remaining == UINT32_C(2147483648) && ramp.dir == -1);
  assert(ramp.accel_steps == UINT32_C(1073741824) && ramp.decel_start == ramp.accel_steps);
  assert(panio_stepper_ramp_first_delay_us(&ramp) == 1000000);
  uint32_t delay;
  assert(panio_stepper_ramp_step(&ramp, &delay) && delay == 585786);
  assert(ramp.position == -1 && ramp.remaining == INT32_MAX);
  /* The next timestamp would overflow a direct 2e12 * k calculation. */
  const uint32_t last_safe = UINT64_MAX / UINT64_C(2000000000000);
  for (uint32_t i = 1; i < last_safe; ++i) assert(panio_stepper_ramp_step(&ramp, &delay));
  assert(delay == 233);
  panio_stepper_ramp_abort(&ramp);
  check_idle(&ramp);
  assert(ramp.position == -(int32_t)last_safe && ramp.steps_done == last_safe);
  ramp.position = INT32_MAX;
  assert(panio_stepper_ramp_plan(&ramp, 1, 100000, 0));
  assert(panio_stepper_ramp_step(&ramp, &delay) && ramp.position == INT32_MIN);
  assert(panio_stepper_ramp_plan(&ramp, -1, 100000, 0));
  assert(panio_stepper_ramp_step(&ramp, &delay) && ramp.position == INT32_MAX);
}

int main(void) {
  check_nulls();
  check_inputs();
  check_profiles();
  check_physics();
  check_odd_triangles();
  check_stop(37, 37, PANIO_STEPPER_ACCEL);
  check_stop(300, 225, PANIO_STEPPER_CRUISE);
  check_halts();
  check_limits();
  puts("PASS stepper_ramp");
}
