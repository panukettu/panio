#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER

#include "panio_hal.h"
#include "panio_stepper_ramp.h"

#include <avr/interrupt.h>
#include <avr/io.h>
#include <util/delay.h>

typedef struct {
  panio_stepper_ramp_t ramp;
  uint32_t due_us;
  panio_err_t *out_err;
  uint8_t task_id;
  uint8_t step, dir, enable;
  bool invert_dir, invert_enable, configured;
  volatile bool active;
} stepper_t;

static stepper_t axes[PANIO_STEPPER_MAX_SLOTS];

#if defined(__AVR_ATmega4809__)

/* TCB3 keeps time and TCB0/1 supply PWM. TCB2 runs at F_CPU/2. */
#define STEP_VECTOR TCB2_INT_vect
#define TICKS_PER_US (F_CPU / 2000000UL)

static bool output_pin(uint8_t pin) {
  return pin <= 21 || pin == 25 || (pin >= 32 && pin <= 34);
}

static void disarm(void) {
  TCB2.CTRLA = 0;
  TCB2.INTCTRL = 0;
  TCB2.INTFLAGS = TCB_CAPT_bm;
}

static void arm(uint16_t ticks) {
  TCB2.CNT = 0;
  TCB2.CCMP = ticks - 1;
  TCB2.CTRLB = TCB_CNTMODE_INT_gc;
  TCB2.INTCTRL = TCB_CAPT_bm;
  TCB2.CTRLA = TCB_CLKSEL_CLKDIV2_gc | TCB_ENABLE_bm;
}

#else

/* Both classic parts have 16-bit Timer1. Timer0 remains the executor clock. */
#define STEP_VECTOR TIMER1_COMPA_vect
#define TICKS_PER_US (F_CPU / 8000000UL)

static bool output_pin(uint8_t pin) {
#if defined(__AVR_ATmega328P__)
  return pin < 20;
#else
  return pin < 24;
#endif
}

static void disarm(void) {
  TCCR1B = 0;
  TIMSK1 &= (uint8_t)~_BV(OCIE1A);
  TIFR1 = _BV(OCF1A);
}

static void arm(uint16_t ticks) {
  TCCR1A = 0;
  TCNT1 = 0;
  OCR1A = ticks - 1;
  TIMSK1 |= _BV(OCIE1A);
  TCCR1B = _BV(WGM12) | _BV(CS11);
}

#endif

/* Split long intervals at the 16-bit counter limit. Compare absolute times across wrap. */
static void rearm(void) {
  disarm();
  uint32_t now = panio_hal_now_us();
  int32_t next = INT32_MAX;
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    if (!axes[i].active) continue;
    int32_t left = (int32_t)(axes[i].due_us - now);
    if (left < next) next = left;
  }
  if (next == INT32_MAX) return;
  if (next < 8) next = 8;
  if ((uint32_t)next > UINT16_MAX / TICKS_PER_US) next = UINT16_MAX / TICKS_PER_US;
  arm((uint16_t)(next * TICKS_PER_US));
}

static void finish(stepper_t *s) {
  if (s->out_err) *s->out_err = PANIO_OK;
  s->active = false;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = s->task_id});
}

ISR(STEP_VECTOR) {
  disarm();
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    stepper_t *s = &axes[i];
    if (!s->active) continue;
    uint32_t now = panio_hal_now_us();
    if ((int32_t)(now - s->due_us) < 0) continue;
    panio_hal_gpio_write(s->step, true);
    _delay_us(2);
    panio_hal_gpio_write(s->step, false);

    /* Let the timebase tick during wide ramp arithmetic. Our own IRQ is disarmed. */
    sei();
    uint32_t next_us;
    panio_stepper_ramp_step(&s->ramp, &next_us);
    cli();
    if (next_us) {
      /* Keep the pulse train on schedule without replaying missed intervals in a burst. */
      if (now - s->due_us >= next_us) s->due_us = now;
      s->due_us += next_us;
    } else {
      finish(s);
      /* The AVR sleep loop returns only on a HAL-local event or a due alarm. */
      panio_hal_arm_alarm_ms(panio_hal_now_ms());
    }
  }
  rearm();
}

panio_err_t panio_hal_stepper_configure(uint8_t slot, uint8_t step, uint8_t dir, uint8_t enable,
                                        bool invert_dir, bool invert_enable) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS || !output_pin(step) || !output_pin(dir) ||
      (enable != PANIO_PIN_NONE && !output_pin(enable)) ||
      step == dir || step == enable || dir == enable) return PANIO_ERR_INVALID;
  stepper_t *s = &axes[slot];
  if (s->active) return PANIO_ERR_BUSY;
  panio_hal_gpio_configure(step, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  panio_hal_gpio_configure(dir, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
  if (enable != PANIO_PIN_NONE) {
    panio_hal_gpio_configure(enable, PANIO_GPIO_OUTPUT, PANIO_GPIO_PULL_NONE);
    panio_hal_gpio_write(enable, invert_enable);
  }
  panio_stepper_ramp_init(&s->ramp);
  s->step = step;
  s->dir = dir;
  s->enable = enable;
  s->invert_dir = invert_dir;
  s->invert_enable = invert_enable;
  s->configured = true;
  return PANIO_OK;
}

void panio_hal_stepper_set_enabled(uint8_t slot, bool enabled) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return;
  stepper_t *s = &axes[slot];
  if (s->configured && s->enable != PANIO_PIN_NONE)
    panio_hal_gpio_write(s->enable, enabled != s->invert_enable);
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
  stepper_t *s = &axes[slot];
  if (s->active) return PANIO_ERR_BUSY;
  if (!s->configured || !panio_stepper_ramp_plan(&s->ramp, delta, speed, accel))
    return PANIO_ERR_INVALID;
#if !defined(__AVR_ATmega4809__)
  /* Leave Timer1 alone if a PWM output is connected to it. */
  if (delta && (TCCR1A & 0xFC)) {
    panio_stepper_ramp_abort(&s->ramp);
    return PANIO_ERR_BUSY;
  }
#endif
  s->task_id = task_id;
  s->out_err = out_err;
  uint32_t delay = panio_stepper_ramp_first_delay_us(&s->ramp);
  uint32_t irq = panio_hal_irq_save();
  if (delay) {
    panio_hal_gpio_write(s->dir, (delta > 0) != s->invert_dir);
    s->due_us = panio_hal_now_us() + delay;
    s->active = true;
    rearm();
  } else finish(s);
  panio_hal_irq_restore(irq);
  return PANIO_OK;
}

void panio_hal_stepper_stop(uint8_t slot, bool smooth) {
  if (slot >= PANIO_STEPPER_MAX_SLOTS) return;
  stepper_t *s = &axes[slot];
  uint32_t irq = panio_hal_irq_save();
  if (s->active) {
    uint32_t last = s->due_us - s->ramp.cur_delay_us;
    if (smooth) panio_stepper_ramp_stop_smooth(&s->ramp);
    else panio_stepper_ramp_abort(&s->ramp);
    if (s->ramp.remaining) s->due_us = last + s->ramp.cur_delay_us;
    else finish(s);
    rearm();
  }
  panio_hal_irq_restore(irq);
}

#endif
