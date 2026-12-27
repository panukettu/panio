#ifndef PANIO_NET_INTERNAL_H
#define PANIO_NET_INTERNAL_H

#include <string.h>
#include "panio_hal.h"

/* Each transport owns one timer. Under the lwIP lock, expire returns its next deadline. */
static uint64_t panio_net_expire(uint64_t now_us);
static uint64_t panio_net_deadline_us = UINT64_MAX;
static inline void panio_net_tick(void);

#ifdef ESP_PLATFORM

#include "esp_timer.h"
#include "hal_esp32_internal.h"
#include "lwip/tcpip.h"

static inline bool panio_net_on_radio_core(void) { return panio_esp32_on_radio_core(); }
static inline void panio_net_lock(void) { LOCK_TCPIP_CORE(); }
static inline void panio_net_unlock(void) { UNLOCK_TCPIP_CORE(); }
static inline void panio_net_push(panio_isr_event_t event) { panio_esp32_push(0, event); }
static inline uint64_t panio_net_now_us(void) { return (uint64_t)esp_timer_get_time(); }

static esp_timer_handle_t panio_net_timer;

static void panio_net_on_timer(void *context) {
  (void)context;
  panio_net_lock();
  panio_net_tick();
  panio_net_unlock();
}

static inline bool panio_net_start(const char *name) {
  const esp_timer_create_args_t args = {.callback = panio_net_on_timer, .name = name};
  if (panio_esp32_netif_init() != ESP_OK) return false;
  return panio_net_timer != NULL || esp_timer_create(&args, &panio_net_timer) == ESP_OK;
}

/* sys_timeout would not wake lwIP's sleeping thread. */
static inline void panio_net_arm(uint64_t deadline_us) {
  uint64_t now = panio_net_now_us();
  esp_timer_stop(panio_net_timer);
  esp_timer_start_once(panio_net_timer, deadline_us > now ? deadline_us - now : 0);
}

#else

#include "hal_rp2_internal.h"
#include "pico/cyw43_arch.h"

static inline bool panio_net_on_radio_core(void) { return get_core_num() == 0; }
static inline void panio_net_lock(void) { cyw43_arch_lwip_begin(); }
static inline void panio_net_unlock(void) { cyw43_arch_lwip_end(); }
static inline void panio_net_push(panio_isr_event_t event) { panio_rt_isr_push(event); }
static inline uint64_t panio_net_now_us(void) { return time_us_64(); }

static inline bool panio_net_start(const char *name) {
  (void)name;
  return panio_rp2_cyw43_init();
}

static void panio_net_on_timer(async_context_t *context, async_at_time_worker_t *worker) {
  (void)context, (void)worker;
  panio_net_tick();
}

static async_at_time_worker_t panio_net_timer = {.do_work = panio_net_on_timer};

static inline void panio_net_arm(uint64_t deadline_us) {
  async_context_t *context = cyw43_arch_async_context();
  async_context_remove_at_time_worker(context, &panio_net_timer);
  async_context_add_at_time_worker_at(context, &panio_net_timer, from_us_since_boot(deadline_us));
}

#endif

static inline void panio_net_set_deadline(uint64_t deadline_us) {
  if (deadline_us >= panio_net_deadline_us) return;
  panio_net_deadline_us = deadline_us;
  panio_net_arm(deadline_us);
}

static inline void panio_net_tick(void) {
  panio_net_deadline_us = UINT64_MAX;
  panio_net_set_deadline(panio_net_expire(panio_net_now_us()));
}

#endif
