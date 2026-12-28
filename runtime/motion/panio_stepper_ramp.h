#ifndef PANIO_STEPPER_RAMP_H
#define PANIO_STEPPER_RAMP_H

#include <stdbool.h>
#include <stdint.h>

typedef enum {
  PANIO_STEPPER_IDLE = 0,
  PANIO_STEPPER_ACCEL,
  PANIO_STEPPER_CRUISE,
  PANIO_STEPPER_DECEL
} panio_stepper_phase_t;

typedef struct {
  int32_t position;
  uint32_t remaining;
  uint32_t steps_done;
  uint32_t accel_steps;
  uint32_t decel_start;
  uint32_t min_delay_us;
  uint32_t max_delay_us;
  uint32_t cur_delay_us;
  uint32_t accel_sps2;
  uint32_t max_speed_sps;
  int8_t dir;
  uint8_t phase; /* panio_stepper_phase_t for the pending interval */
  bool stopping;
  bool triangular;

  uint8_t repeats;
  uint32_t last_accel_us;
  uint32_t time_squared; /* First period squared in half-us ticks, zero for wide arithmetic. */
} panio_stepper_ramp_t;

/* Serialize access to each ramp with its timer ISR. Position wraps modulo 2^32. */
void panio_stepper_ramp_init(panio_stepper_ramp_t *ramp);

/* Plan relative to position at 1..100000 steps/s. Zero acceleration selects
   constant speed. An odd triangular move has one cruise interval in the middle. */
bool panio_stepper_ramp_plan(panio_stepper_ramp_t *ramp, int32_t delta_steps,
                             uint32_t max_speed_sps, uint32_t accel_sps2);

/* Set DIR after planning, then arm the first pulse with this delay. Zero means idle. */
uint32_t panio_stepper_ramp_first_delay_us(const panio_stepper_ramp_t *ramp);

/* On timer expiry, true commits one pulse NOW. The optional out_next_delay_us
   gives the rearm delay or zero to disarm. False means no pulse (idle). */
bool panio_stepper_ramp_step(panio_stepper_ramp_t *ramp, uint32_t *out_next_delay_us);

/* At a pulse boundary, replace the pending delay with cur_delay_us. With no
   acceleration history, a smooth stop disarms immediately. */
void panio_stepper_ramp_stop_smooth(panio_stepper_ramp_t *ramp);

/* Disarm immediately, preserving the pulse count and position. */
void panio_stepper_ramp_abort(panio_stepper_ramp_t *ramp);

#endif
