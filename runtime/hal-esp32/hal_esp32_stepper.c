#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER

#include "hal_esp32_internal.h"
#include "panio_stepper_ramp.h"

#include <sys/lock.h>
#include "driver/gpio.h"
#include "driver/gptimer.h"
#include "esp_attr.h"
#include "esp_rom_sys.h"

typedef struct {
  uint8_t core, task_id;
} wake_t;

typedef struct {
  panio_stepper_ramp_t ramp;
  uint64_t due_us;
  panio_err_t *out_err;
  wake_t owner;
  uint8_t step, dir, enable;
  bool invert_dir, invert_enable, configured;
} stepper_t;

static stepper_t axes[PANIO_STEPPER_MAX_SLOTS];
static gptimer_handle_t timer;
static _lock_t config_lock;

static uint64_t IRAM_ATTR now_us(void) {
  uint64_t count;
  gptimer_get_raw_count(timer, &count);
  return count;
}

static void IRAM_ATTR rearm(void) {
  uint64_t next = UINT64_MAX;
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    stepper_t *s = &axes[i];
    if (s->ramp.remaining && s->due_us < next) next = s->due_us;
  }
  gptimer_alarm_config_t alarm = {.alarm_count = next};
  gptimer_set_alarm_action(timer, next == UINT64_MAX ? NULL : &alarm);
}

static wake_t IRAM_ATTR finish(stepper_t *s) {
  if (s->out_err) *s->out_err = PANIO_OK;
  return s->owner;
}

static void IRAM_ATTR push_wake(wake_t wake) {
  panio_esp32_push(wake.core, (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = wake.task_id});
}

/* Pulse coincident axes together before computing any of their next intervals. */
static bool IRAM_ATTR on_alarm(gptimer_handle_t handle, const gptimer_alarm_event_data_t *event,
                               void *context) {
  (void)handle;
  (void)event;
  (void)context;
  wake_t wakes[PANIO_STEPPER_MAX_SLOTS];
  uint8_t count = 0;
  uint32_t irq = panio_hal_irq_save();
  uint64_t now = now_us();
  uint8_t due = 0;
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    stepper_t *s = &axes[i];
    if (!s->ramp.remaining || s->due_us > now) continue;
    due |= 1u << i;
    gpio_set_level(s->step, 1);
  }
  if (due) esp_rom_delay_us(2);
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    if (due & (1u << i)) gpio_set_level(axes[i].step, 0);
  }
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    if (!(due & (1u << i))) continue;
    stepper_t *s = &axes[i];
    uint32_t next_us;
    panio_stepper_ramp_step(&s->ramp, &next_us);
    if (next_us) s->due_us = now + next_us;
    else wakes[count++] = finish(s);
  }
  rearm();
  panio_hal_irq_restore(irq);
  for (uint8_t i = 0; i < count; i++) push_wake(wakes[i]);
  return false;
}

static bool ensure_timer(void) {
  if (timer) return true;
  gptimer_config_t config = {
      .clk_src = GPTIMER_CLK_SRC_DEFAULT,
      .direction = GPTIMER_COUNT_UP,
      .resolution_hz = 1000000,
  };
  gptimer_event_callbacks_t callbacks = {.on_alarm = on_alarm};
  gptimer_handle_t handle;
  if (gptimer_new_timer(&config, &handle) != ESP_OK) return false;
  if (gptimer_register_event_callbacks(handle, &callbacks, NULL) == ESP_OK &&
      gptimer_enable(handle) == ESP_OK) {
    if (gptimer_start(handle) == ESP_OK) {
      timer = handle;
      return true;
    }
    gptimer_disable(handle);
  }
  gptimer_del_timer(handle);
  return false;
}

static bool output_pin(uint8_t pin) {
#ifdef PANIO_ESP32_POWER_HOLD_PIN
  if (pin == PANIO_ESP32_POWER_HOLD_PIN) return false;
#endif
  return pin < GPIO_NUM_MAX && GPIO_IS_VALID_OUTPUT_GPIO(pin);
}

static panio_err_t configure(stepper_t *s, uint8_t step, uint8_t dir, uint8_t enable,
                             bool invert_dir, bool invert_enable) {
  if (!ensure_timer()) return PANIO_ERR_BUSY;
  uint32_t irq = panio_hal_irq_save();
  bool busy = s->ramp.remaining != 0;
  if (!busy) s->configured = false;
  panio_hal_irq_restore(irq);
  if (busy) return PANIO_ERR_BUSY;

  gpio_config_t pins = {
      .mode = GPIO_MODE_OUTPUT,
      .pin_bit_mask = (UINT64_C(1) << step) | (UINT64_C(1) << dir),
  };
  gpio_set_level(step, 0);
  gpio_set_level(dir, 0);
  if (enable != PANIO_PIN_NONE) {
    pins.pin_bit_mask |= UINT64_C(1) << enable;
    gpio_set_level(enable, invert_enable);
  }
  if (gpio_config(&pins) != ESP_OK) return PANIO_ERR_INVALID;
  irq = panio_hal_irq_save();
  panio_stepper_ramp_init(&s->ramp);
  s->step = step;
  s->dir = dir;
  s->enable = enable;
  s->invert_dir = invert_dir;
  s->invert_enable = invert_enable;
  s->configured = true;
  panio_hal_irq_restore(irq);
  return PANIO_OK;
}

panio_err_t panio_hal_stepper_configure(uint8_t slot, uint8_t step, uint8_t dir, uint8_t enable,
                                        bool invert_dir, bool invert_enable) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS || !output_pin(step) || !output_pin(dir) ||
      (enable != PANIO_PIN_NONE && !output_pin(enable)) ||
      step == dir || step == enable || dir == enable) return PANIO_ERR_INVALID;
  _lock_acquire(&config_lock);
  panio_err_t err = configure(&axes[slot], step, dir, enable, invert_dir, invert_enable);
  _lock_release(&config_lock);
  return err;
}

void panio_hal_stepper_set_enabled(uint8_t slot, bool enabled) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return;
  stepper_t *s = &axes[slot];
  uint32_t irq = panio_hal_irq_save();
  if (s->configured && s->enable != PANIO_PIN_NONE)
    gpio_set_level(s->enable, enabled != s->invert_enable);
  panio_hal_irq_restore(irq);
}

int32_t panio_hal_stepper_position(uint8_t slot) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return 0;
  uint32_t irq = panio_hal_irq_save();
  int32_t position = axes[slot].ramp.position;
  panio_hal_irq_restore(irq);
  return position;
}

void panio_hal_stepper_set_position(uint8_t slot, int32_t pos) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return;
  uint32_t irq = panio_hal_irq_save();
  if (axes[slot].configured) axes[slot].ramp.position = pos;
  panio_hal_irq_restore(irq);
}

panio_err_t panio_hal_stepper_move_async(uint8_t slot, int32_t delta, uint32_t speed,
                                         uint32_t accel, uint8_t task_id, panio_err_t *out_err) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return PANIO_ERR_INVALID;
  wake_t wake;
  bool completed = false;
  stepper_t *s = &axes[slot];
  uint32_t irq = panio_hal_irq_save();
  panio_err_t err = PANIO_OK;
  if (s->ramp.remaining) err = PANIO_ERR_BUSY;
  else if (!s->configured || !panio_stepper_ramp_plan(&s->ramp, delta, speed, accel))
    err = PANIO_ERR_INVALID;
  else {
    s->owner.task_id = task_id;
    s->out_err = out_err;
#if PANIO_CORES > 1
    s->owner.core = panio_hal_core_id();
#endif
    uint32_t delay = panio_stepper_ramp_first_delay_us(&s->ramp);
    if (delay) {
      gpio_set_level(s->dir, (delta > 0) != s->invert_dir);
      s->due_us = now_us() + delay;
      rearm();
    } else {
      wake = finish(s);
      completed = true;
    }
  }
  panio_hal_irq_restore(irq);
  if (completed) push_wake(wake);
  return err;
}

void panio_hal_stepper_stop(uint8_t slot, bool smooth) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return;
  wake_t wake;
  bool completed = false;
  stepper_t *s = &axes[slot];
  uint32_t irq = panio_hal_irq_save();
  if (s->ramp.remaining) {
    uint64_t last = s->due_us - s->ramp.cur_delay_us;
    if (smooth) panio_stepper_ramp_stop_smooth(&s->ramp);
    else panio_stepper_ramp_abort(&s->ramp);
    if (s->ramp.remaining) s->due_us = last + s->ramp.cur_delay_us;
    else {
      wake = finish(s);
      completed = true;
    }
    rearm();
  }
  panio_hal_irq_restore(irq);
  if (completed) push_wake(wake);
}

#endif
