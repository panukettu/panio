#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER

#include "panio_hal.h"
#include "panio_stepper_ramp.h"
#include "hardware/gpio.h"
#include "hardware/sync.h"
#include "hardware/timer.h"

typedef struct {
  panio_stepper_ramp_t ramp;
  uint64_t due_us;
  panio_err_t *out_err;
  uint8_t task_id, core;
  uint8_t step, dir, enable;
  bool invert_dir, invert_enable, configured, active;
} stepper_t;

static stepper_t axes[PANIO_STEPPER_MAX_SLOTS];
static spin_lock_t *axis_lock;
/* An alarm serves all moves on its core so that wakes reach their originating executor. */
static int alarms[2] = {-1, -1};

static void __attribute__((constructor)) claim_axis_lock(void) {
  axis_lock = spin_lock_instance((uint)spin_lock_claim_unused(true));
}

static void finish(stepper_t *s) {
  if (s->out_err) *s->out_err = PANIO_OK;
  s->active = false;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = s->task_id});
}

static void rearm(uint core) {
  uint64_t next = UINT64_MAX;
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    stepper_t *s = &axes[i];
    if (s->active && s->core == core && s->due_us < next) next = s->due_us;
  }
  uint alarm = (uint)alarms[core];
  if (next == UINT64_MAX) {
    hardware_alarm_cancel(alarm);
    hardware_alarm_set_callback(alarm, NULL);
    hardware_alarm_unclaim(alarm);
    alarms[core] = -1;
  } else if (hardware_alarm_set_target(alarm, from_us_since_boot(next))) {
    /* A past target leaves the SDK's high word unchanged, even for a forced IRQ. */
    if (hardware_alarm_set_target(alarm, from_us_since_boot(time_us_64() + 4)))
      hardware_alarm_force_irq(alarm);
  }
}

static void on_alarm(uint alarm) {
  (void)alarm;
  uint core = get_core_num();
  uint32_t irq = spin_lock_blocking(axis_lock);
  uint64_t now = time_us_64();
  uint32_t pins = 0;
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    stepper_t *s = &axes[i];
    if (!s->active || s->core != core || s->due_us > now) continue;
    if (s->ramp.remaining) pins |= 1u << s->step;
  }
  if (pins) {
    gpio_set_mask(pins);
    busy_wait_us_32(2);
    gpio_clr_mask(pins);
  }
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    stepper_t *s = &axes[i];
    if (!s->active || s->core != core || s->due_us > now) continue;
    uint32_t next_us;
    panio_stepper_ramp_step(&s->ramp, &next_us);
    if (next_us) s->due_us = now + next_us;
    else finish(s);
  }
  rearm(core);
  spin_unlock(axis_lock, irq);
}

static bool claim_alarm(uint core) {
  if (alarms[core] >= 0) return true;
  int alarm = hardware_alarm_claim_unused(false);
  if (alarm < 0) return false;
  hardware_alarm_set_callback((uint)alarm, on_alarm);
  alarms[core] = alarm;
  return true;
}

static bool output_pin(uint8_t pin) { return pin < NUM_BANK0_GPIOS && pin < 32; }

panio_err_t panio_hal_stepper_configure(uint8_t slot, uint8_t step, uint8_t dir, uint8_t enable,
                                        bool invert_dir, bool invert_enable) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS || !output_pin(step) || !output_pin(dir) ||
      (enable != PANIO_PIN_NONE && !output_pin(enable)) ||
      step == dir || step == enable || dir == enable) return PANIO_ERR_INVALID;
  stepper_t *s = &axes[slot];
  uint32_t irq = spin_lock_blocking(axis_lock);
  if (s->active) {
    spin_unlock(axis_lock, irq);
    return PANIO_ERR_BUSY;
  }
  panio_hal_gpio_configure(step, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_configure(dir, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  if (enable != PANIO_PIN_NONE) {
    panio_hal_gpio_configure(enable, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
    gpio_put(enable, invert_enable);
    gpio_set_dir(enable, GPIO_OUT);
  }
  panio_stepper_ramp_init(&s->ramp);
  s->step = step;
  s->dir = dir;
  s->enable = enable;
  s->invert_dir = invert_dir;
  s->invert_enable = invert_enable;
  s->configured = true;
  spin_unlock(axis_lock, irq);
  return PANIO_OK;
}

void panio_hal_stepper_set_enabled(uint8_t slot, bool enabled) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return;
  stepper_t *s = &axes[slot];
  uint32_t irq = spin_lock_blocking(axis_lock);
  if (s->configured && s->enable != PANIO_PIN_NONE)
    gpio_put(s->enable, enabled != s->invert_enable);
  spin_unlock(axis_lock, irq);
}

int32_t panio_hal_stepper_position(uint8_t slot) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return 0;
  uint32_t irq = spin_lock_blocking(axis_lock);
  int32_t position = axes[slot].ramp.position;
  spin_unlock(axis_lock, irq);
  return position;
}

void panio_hal_stepper_set_position(uint8_t slot, int32_t pos) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return;
  uint32_t irq = spin_lock_blocking(axis_lock);
  if (axes[slot].configured) axes[slot].ramp.position = pos;
  spin_unlock(axis_lock, irq);
}

panio_err_t panio_hal_stepper_move_async(uint8_t slot, int32_t delta, uint32_t speed,
                                         uint32_t accel, uint8_t task_id, panio_err_t *out_err) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return PANIO_ERR_INVALID;
  stepper_t *s = &axes[slot];
  uint32_t irq = spin_lock_blocking(axis_lock);
  panio_err_t err = PANIO_OK;
  if (s->active) err = PANIO_ERR_BUSY;
  else if (!s->configured || !panio_stepper_ramp_plan(&s->ramp, delta, speed, accel))
    err = PANIO_ERR_INVALID;
  else if (delta && !claim_alarm(get_core_num())) {
    panio_stepper_ramp_abort(&s->ramp);
    err = PANIO_ERR_BUSY;
  } else {
    s->task_id = task_id;
    s->out_err = out_err;
    uint32_t delay = panio_stepper_ramp_first_delay_us(&s->ramp);
    if (delay) {
      s->core = get_core_num();
      s->active = true;
      gpio_put(s->dir, (delta > 0) != s->invert_dir);
      s->due_us = time_us_64() + delay;
      rearm(s->core);
    } else finish(s);
  }
  spin_unlock(axis_lock, irq);
  return err;
}

void panio_hal_stepper_stop(uint8_t slot, bool smooth) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return;
  stepper_t *s = &axes[slot];
  uint32_t irq = spin_lock_blocking(axis_lock);
  if (s->active && s->ramp.remaining) {
    uint64_t last = s->due_us - s->ramp.cur_delay_us;
    if (smooth) panio_stepper_ramp_stop_smooth(&s->ramp);
    else panio_stepper_ramp_abort(&s->ramp);
    if (s->ramp.remaining) s->due_us = last + s->ramp.cur_delay_us;
    else if (s->core == get_core_num()) finish(s);
    else s->due_us = 0; /* The owner's IRQ delivers the wake without another pulse. */
    rearm(s->core);
  }
  spin_unlock(axis_lock, irq);
}

#endif
