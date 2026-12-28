#include "panio_stepper_ramp.h"

/* t(k)^2 in half-microseconds squared is TIME_SCALE * k / a. */
#define TIME_SCALE UINT64_C(8000000000000)

static uint32_t isqrt64(uint64_t value) {
  uint64_t root = 0;
  for (uint64_t bit = UINT64_C(1) << 62; bit; bit >>= 2) {
    if (value >= root + bit) {
      value -= root + bit;
      root = (root >> 1) + bit;
    } else {
      root >>= 1;
    }
  }
  return (uint32_t)root;
}

static void plan_accel(panio_stepper_ramp_t *ramp) {
  uint64_t speed = ramp->max_speed_sps;
  uint64_t steps = speed * speed / (2ULL * ramp->accel_sps2);
  if (!steps) steps = 1;
  ramp->triangular = steps > ramp->remaining / 2u;
  if (ramp->triangular) steps = ramp->remaining / 2u;
  ramp->accel_steps = (uint32_t)steps;
  ramp->decel_start -= ramp->accel_steps;
  uint64_t time_squared = TIME_SCALE / ramp->accel_sps2;
  /* Reserve three bits for q*(2d-1)^2. The largest ratio is 6 at k=2. */
  if (time_squared <= UINT32_MAX / 8u) ramp->time_squared = (uint32_t)time_squared;
  uint32_t first = (isqrt64(time_squared) + 1u) / 2u;
  if (first > 1000000u) first = 1000000u;
  if (first > ramp->min_delay_us) ramp->max_delay_us = first;
  ramp->phase = PANIO_STEPPER_ACCEL;
}

/* For k >= 2, r = (sqrt(k) - sqrt(k-1))^2 satisfies r + 1/r = 4k-2.
   The interval rounds to at least d iff x/y = a*(2d-1)^2 / TIME_SCALE <= r.
   The increasing map z -> 4k-2 - 1/z fixes r and strictly reduces the denominator. */
static bool period_at_least(const panio_stepper_ramp_t *ramp, uint32_t k, uint32_t d) {
  uint32_t q = 4u * (k - 1u) + 2u;
  uint32_t half_us = 2u * d - 1u;
  /* Only a boundary within one squared period needs the full fraction. */
  if (ramp->time_squared) {
    uint32_t square = half_us * half_us;
    uint32_t product = q * square;
    if (product <= ramp->time_squared) return true;
    if (product - ramp->time_squared > square) return false;
  }
  uint64_t x = (uint64_t)half_us * half_us * ramp->accel_sps2;
  uint64_t y = TIME_SCALE;
  while (x < y) {
    uint64_t product = x * q;
    if (product <= y) return true;
    uint64_t remainder = product - y;
    y = x;
    x = remainder;
  }
  return false;
}

static uint32_t interval(panio_stepper_ramp_t *ramp, uint32_t k) {
  if (k == 1) return ramp->max_delay_us;
  uint32_t prev = ramp->cur_delay_us;
  bool decel = ramp->phase == PANIO_STEPPER_DECEL;
  uint32_t edge = decel ? prev + 1u : prev;

  /* Monotonicity lets one comparison cover an entire run of equal periods. */
  enum { LOOKAHEAD = 64 };
  if (k >= LOOKAHEAD * prev) {
    uint32_t ahead = decel ? k - LOOKAHEAD : k + LOOKAHEAD;
    if (ahead <= ramp->accel_steps && period_at_least(ramp, ahead, edge) != decel) {
      ramp->repeats = LOOKAHEAD;
      return prev;
    }
  }
  if (period_at_least(ramp, k, edge) != decel) return prev;

  /* At k >= prev (>= 10) the change is under 1 us. From k=2 onward
     adjacent periods are within a factor of two. */
  if (k >= prev) return decel ? prev + 1u : prev - 1u;
  uint32_t lo = decel ? prev + 1u : ramp->min_delay_us;
  uint32_t hi = decel ? 2u * prev : prev - 1u;
  while (lo < hi) {
    uint32_t mid = (lo + hi + 1u) / 2u;
    if (period_at_least(ramp, k, mid)) lo = mid;
    else hi = mid - 1u;
  }
  return lo;
}

void panio_stepper_ramp_init(panio_stepper_ramp_t *ramp) {
  if (!ramp) return;
  *ramp = (panio_stepper_ramp_t){0};
}

void panio_stepper_ramp_abort(panio_stepper_ramp_t *ramp) {
  if (!ramp) return;
  ramp->remaining = 0;
  ramp->cur_delay_us = 0;
  ramp->dir = 0;
  ramp->phase = PANIO_STEPPER_IDLE;
  ramp->stopping = false;
}

bool panio_stepper_ramp_plan(panio_stepper_ramp_t *ramp, int32_t delta_steps,
                             uint32_t max_speed_sps, uint32_t accel_sps2) {
  if (!ramp || max_speed_sps == 0 || max_speed_sps > 100000u) return false;
  *ramp = (panio_stepper_ramp_t){
    .position = ramp->position,
    .remaining = delta_steps < 0 ? 0u - (uint32_t)delta_steps : (uint32_t)delta_steps,
    .accel_sps2 = accel_sps2,
    .max_speed_sps = max_speed_sps
  };
  ramp->min_delay_us = (1000000u + max_speed_sps / 2u) / max_speed_sps;
  ramp->max_delay_us = ramp->min_delay_us;
  ramp->decel_start = ramp->remaining;
  if (!delta_steps) return true;
  ramp->dir = delta_steps < 0 ? -1 : 1;
  ramp->phase = PANIO_STEPPER_CRUISE;
  if (accel_sps2 && ramp->remaining > 1) plan_accel(ramp);
  ramp->cur_delay_us = ramp->max_delay_us;
  return true;
}

uint32_t panio_stepper_ramp_first_delay_us(const panio_stepper_ramp_t *ramp) {
  return ramp ? ramp->cur_delay_us : 0u;
}

static void start_decel(panio_stepper_ramp_t *ramp) {
  ramp->repeats = 0;
  ramp->phase = PANIO_STEPPER_DECEL;
  ramp->cur_delay_us = ramp->last_accel_us;
}

void panio_stepper_ramp_stop_smooth(panio_stepper_ramp_t *ramp) {
  if (!ramp) return;
  if (ramp->phase == PANIO_STEPPER_IDLE || ramp->phase == PANIO_STEPPER_DECEL) return;
  if (!ramp->steps_done || !ramp->accel_steps) {
    panio_stepper_ramp_abort(ramp);
    return;
  }
  ramp->remaining = ramp->phase == PANIO_STEPPER_ACCEL ? ramp->steps_done : ramp->accel_steps;
  ramp->decel_start = ramp->steps_done;
  ramp->stopping = true;
  start_decel(ramp);
}

static void advance(panio_stepper_ramp_t *ramp) {
  if (ramp->phase == PANIO_STEPPER_ACCEL) {
    ramp->last_accel_us = ramp->cur_delay_us;
    if (ramp->steps_done < ramp->accel_steps) {
      ramp->cur_delay_us = interval(ramp, ramp->steps_done + 1u);
      return;
    }
    if (ramp->steps_done < ramp->decel_start) {
      ramp->phase = PANIO_STEPPER_CRUISE;
      ramp->cur_delay_us = ramp->triangular ? interval(ramp, ramp->accel_steps + 1u)
                                           : ramp->min_delay_us;
      return;
    }
  }
  if (ramp->steps_done == ramp->decel_start) start_decel(ramp);
  else if (ramp->phase == PANIO_STEPPER_DECEL) ramp->cur_delay_us = interval(ramp, ramp->remaining);
}

bool panio_stepper_ramp_step(panio_stepper_ramp_t *ramp, uint32_t *out_next_delay_us) {
  if (!ramp || !ramp->remaining) {
    if (out_next_delay_us) *out_next_delay_us = 0;
    return false;
  }
  ramp->position = (int32_t)((uint32_t)ramp->position + ramp->dir);
  ++ramp->steps_done;
  --ramp->remaining;
  if (!ramp->remaining) panio_stepper_ramp_abort(ramp);
  else if (ramp->repeats) --ramp->repeats;
  else advance(ramp);
  if (out_next_delay_us) *out_next_delay_us = ramp->cur_delay_us;
  return true;
}
