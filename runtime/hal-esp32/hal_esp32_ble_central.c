/* BLE central over NimBLE.
 *
 * Shares the host with hal_esp32_ble.c, which starts it because the GATT table must be registered
 * first. Procedures run in the host task, one at a time. A subscription that waits for its
 * notification is not a procedure, so another task can write meanwhile. */

#include "hal_esp32_internal.h"

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL && defined(CONFIG_BT_NIMBLE_ENABLED)

#include <stdatomic.h>
#include <string.h>

#include "esp_timer.h"
#include "host/ble_att.h"
#include "host/ble_gap.h"
#include "host/ble_gatt.h"
#include "host/ble_hs.h"
#include "nimble/nimble_port.h"

#define SYNC_POLL_US 10000
#define SYNC_POLLS 300
#define MAX_TARGETS 4
#define CCCD_UUID 0x2902
#define CHARACTERISTIC_UUID 0x2803
#define ATT_WRITE_HEADER 3

typedef enum {
  IDLE, SCAN, READ, WRITE, SUBSCRIBE, CONNECT, WAIT_LINK, RETRY, CONNECTING, CANCELLING, EXCHANGE_MTU
} kind_t;

typedef struct {
  _Atomic uint8_t owner; /* task_id + 1, 0 = idle */
  panio_ble_err_t *out_err;
} waiter_t;

typedef struct {
  uint8_t *bytes;
  uint16_t cap;
  uint16_t *out_len;
} sink_t;

/* A characteristic of the connected peripheral. */
typedef struct {
  ble_uuid_any_t service;
  ble_uuid_any_t uuid;
  uint16_t handle; /* of the value; 0 = unused */
  uint16_t end;    /* last handle of the service */
  bool notifying;
} target_t;

static waiter_t procedure;
static _Atomic kind_t kind;
static uint32_t limit_ms; /* scan duration or timeout */

static struct {
  panio_ble_scan_result_t *results;
  uint8_t cap;
  uint8_t *out_count;
} scan;

static struct {
  ble_uuid_any_t service;
  ble_uuid_any_t uuid;
  sink_t sink;
  const uint8_t *data;
  uint16_t len;
  bool with_response;
  uint16_t start, end; /* handles of the service; end 0 = not found */
  uint16_t cccd;
  bool past_target; /* discovery has reached the next characteristic */
  target_t *target;
} gatt;

static struct {
  waiter_t waiter;
  sink_t sink;
  uint16_t handle;
  int64_t deadline_us;
} notification;

static target_t targets[MAX_TARGETS];
static uint8_t next_target;
static ble_addr_t peer;
static _Atomic uint16_t link_handle = BLE_HS_CONN_HANDLE_NONE;
static _Atomic bool closing, disconnect_requested;
static struct ble_npl_event disconnect_event;
static esp_timer_handle_t sync_timer;

/* ---- Completion ---- */

static void finish(waiter_t *waiter, panio_ble_err_t err) {
  uint32_t irq = panio_hal_irq_save();
  uint8_t owner = waiter->owner;
  if (owner != 0) *waiter->out_err = err;
  if (waiter == &procedure) kind = IDLE;
  waiter->owner = 0;
  panio_hal_irq_restore(irq);
  if (owner == 0) return;
  panio_esp32_push(
      0, (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = (uint8_t)(owner - 1)});
}

static panio_ble_err_t error_of(int status) {
  switch (status) {
    case 0:
      return PANIO_BLE_OK;
    case BLE_HS_ENOTCONN:
      return PANIO_BLE_NOT_CONNECTED;
    case BLE_HS_EALREADY:
    case BLE_HS_EBUSY:
    case BLE_HS_ENOMEM:
      return PANIO_BLE_BUSY;
    default:
      return PANIO_BLE_IO_ERROR;
  }
}

static void finish_on_error(int status) {
  if (status != 0) finish(&procedure, error_of(status));
}

static bool connecting(void) {
  kind_t step = kind;
  return step == WAIT_LINK || step == RETRY || step == CONNECTING || step == CANCELLING ||
         step == EXCHANGE_MTU;
}

static void finish_connect(panio_ble_err_t err) {
  if (connecting()) finish(&procedure, err);
}

/* NimBLE cuts a longer value without the error that it documents. */
static panio_ble_err_t store(const sink_t *sink, const struct os_mbuf *value) {
  uint16_t len = OS_MBUF_PKTLEN(value);
  int status = ble_hs_mbuf_to_flat(value, sink->bytes, sink->cap, sink->out_len);
  if (status != 0) return error_of(status);
  return len > sink->cap ? PANIO_BLE_BUFFER_OVERFLOW : PANIO_BLE_OK;
}

/* ---- Scan ---- */

/* NimBLE keeps addresses least significant byte first, the ABI as they are written. */
static void reverse_address(uint8_t out[6], const uint8_t in[6]) {
  for (uint8_t i = 0; i < 6; i++) out[i] = in[5 - i];
}

static panio_ble_scan_result_t *result_of(const ble_addr_t *address) {
  uint8_t bytes[6];
  uint8_t count = *scan.out_count;
  reverse_address(bytes, address->val);
  for (uint8_t i = 0; i < count; i++) {
    panio_ble_scan_result_t *known = &scan.results[i];
    if (known->addr_type == address->type && memcmp(known->addr, bytes, sizeof bytes) == 0)
      return known;
  }
  if (count == scan.cap) return NULL;
  panio_ble_scan_result_t *added = &scan.results[count];
  *added = (panio_ble_scan_result_t){.addr_type = address->type};
  memcpy(added->addr, bytes, sizeof bytes);
  *scan.out_count = count + 1;
  return added;
}

static bool copy_name(panio_ble_scan_result_t *result, uint8_t type,
                      const struct ble_gap_disc_desc *report) {
  const struct ble_hs_adv_field *field;
  if (ble_hs_adv_find_field(type, report->data, report->length_data, &field) != 0) return false;
  if (field->length < 2) return false;
  size_t len = field->length - 1u;
  if (len >= sizeof result->name) len = sizeof result->name - 1;
  memcpy(result->name, field->value, len);
  result->name[len] = '\0';
  return true;
}

static int on_scan_event(struct ble_gap_event *event, void *context) {
  (void)context;
  if (event->type == BLE_GAP_EVENT_DISC_COMPLETE)
    finish(&procedure, error_of(event->disc_complete.reason));
  if (event->type != BLE_GAP_EVENT_DISC) return 0;
  panio_ble_scan_result_t *result = result_of(&event->disc.addr);
  if (result == NULL) return 0;
  result->rssi = event->disc.rssi;
  if (!copy_name(result, BLE_HS_ADV_TYPE_COMP_NAME, &event->disc) && result->name[0] == '\0')
    copy_name(result, BLE_HS_ADV_TYPE_INCOMP_NAME, &event->disc);
  return 0;
}

/* NimBLE replaces 0 with a default of its own. */
static int32_t gap_duration(void) {
  if (limit_ms == 0) return 1;
  return limit_ms < INT32_MAX ? (int32_t)limit_ms : BLE_HS_FOREVER;
}

/* Names often come only in the scan response, which an active scan asks for. */
static void start_scan(void) {
  const struct ble_gap_disc_params params = {.passive = 0, .filter_duplicates = 0};
  uint8_t own_type;
  int status = ble_hs_id_infer_auto(0, &own_type);
  if (status == 0) status = ble_gap_disc(own_type, gap_duration(), &params, on_scan_event, NULL);
  finish_on_error(status);
}

/* ---- Notifications ---- */

static esp_timer_handle_t notification_timer;

static void listen(void) {
  notification.sink = gatt.sink;
  notification.handle = gatt.target->handle;
  notification.waiter.out_err = procedure.out_err;
  notification.waiter.owner = procedure.owner;
  procedure.owner = 0;
  notification.deadline_us = INT64_MAX;
  if (limit_ms == UINT32_MAX) return;
  uint64_t delay_us = UINT64_C(1000) * limit_ms;
  notification.deadline_us = esp_timer_get_time() + (int64_t)delay_us;
  esp_timer_start_once(notification_timer, delay_us);
}

static void stop_listening(panio_ble_err_t err) {
  esp_timer_stop(notification_timer);
  notification.handle = 0;
  finish(&notification.waiter, err);
}

/* An expiry queued just before its notification arrived must not end the next subscription. */
static void on_expiry(struct ble_npl_event *event) {
  (void)event;
  if (notification.handle != 0 && esp_timer_get_time() >= notification.deadline_us)
    stop_listening(PANIO_BLE_IO_ERROR);
}

static void on_notification(uint16_t handle, const struct os_mbuf *value) {
  if (notification.handle == 0 || notification.handle != handle) return;
  stop_listening(store(&notification.sink, value));
}

/* ---- Link ---- */

static void start_connect(void);
static void start_in_host(void);

static void terminate(void) {
  closing = true;
  if (ble_gap_terminate(link_handle, BLE_ERR_REM_USER_CONN_TERM) != 0) closing = false;
}

/* Values beyond 20 bytes need the larger MTU, but a peripheral may refuse it. */
static int on_mtu(uint16_t link, const struct ble_gatt_error *error, uint16_t mtu, void *context) {
  (void)mtu, (void)context;
  if (link != link_handle || kind != EXCHANGE_MTU) return 0;
  bool lost = closing || disconnect_requested || error->status == BLE_HS_ENOTCONN;
  finish_connect(lost ? PANIO_BLE_NOT_CONNECTED : PANIO_BLE_OK);
  return 0;
}

/* NimBLE's own repetition may succeed when no connect waits for it any more. */
static void on_connected(int status, uint16_t handle) {
  if (status != 0) {
    finish_connect(PANIO_BLE_NOT_CONNECTED);
    return;
  }
  closing = !connecting() || kind == CANCELLING;
  link_handle = handle;
  if (closing) {
    terminate();
    finish_connect(PANIO_BLE_NOT_CONNECTED);
    return;
  }
  kind = EXCHANGE_MTU;
  if (ble_gattc_exchange_mtu(handle, on_mtu, NULL) != 0) finish_connect(PANIO_BLE_OK);
}

static void on_terminate_failed(void) {
  closing = false;
  finish_connect(PANIO_BLE_IO_ERROR);
}

/* NimBLE itself fails the GATT procedure of the link. */
static void drop_link(void) {
  link_handle = BLE_HS_CONN_HANDLE_NONE;
  closing = false;
  memset(targets, 0, sizeof targets);
  stop_listening(PANIO_BLE_NOT_CONNECTED);
}

static int on_link_event(struct ble_gap_event *event, void *context) {
  (void)context;
  switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
      on_connected(event->connect.status, event->connect.conn_handle);
      break;
    case BLE_GAP_EVENT_DISCONNECT:
      drop_link();
      if (kind == WAIT_LINK) start_connect();
      break;
    case BLE_GAP_EVENT_TERM_FAILURE:
      on_terminate_failed();
      break;
    case BLE_GAP_EVENT_REATTEMPT_COUNT: /* instead of a disconnect, when no packet ever arrived */
      drop_link();
      if (kind == CANCELLING) finish_connect(PANIO_BLE_NOT_CONNECTED);
      else if (connecting()) {
        kind = RETRY;
        start_in_host();
      }
      break;
    case BLE_GAP_EVENT_NOTIFY_RX:
      on_notification(event->notify_rx.attr_handle, event->notify_rx.om);
      break;
    default:
      break;
  }
  return 0;
}

/* While the previous link closes, its disconnect starts the connection. An attempt that is already
 * active is NimBLE's own repetition of this one. */
static void start_connect(void) {
  uint8_t own_type;
  if (closing) {
    kind = WAIT_LINK;
    return;
  }
  kind = CONNECTING;
  if (link_handle != BLE_HS_CONN_HANDLE_NONE) {
    finish(&procedure, PANIO_BLE_BUSY);
    return;
  }
  if (ble_gap_conn_active()) return;
  int status = ble_hs_id_infer_auto(0, &own_type);
  if (status == 0)
    status = ble_gap_connect(own_type, &peer, gap_duration(), NULL, on_link_event, NULL);
  finish_on_error(status);
}

/* Active GAP and MTU procedures, including their cancellation, belong to the host task. */
static void on_disconnect(struct ble_npl_event *event) {
  (void)event;
  if (closing || kind == RETRY) finish_connect(PANIO_BLE_NOT_CONNECTED);
  else {
    if (link_handle == BLE_HS_CONN_HANDLE_NONE && ble_gap_conn_active()) {
      ble_gap_conn_cancel();
      if (kind == CONNECTING) kind = CANCELLING;
    }
    if (link_handle != BLE_HS_CONN_HANDLE_NONE && !closing) terminate();
  }
  disconnect_requested = false;
}

void panio_hal_ble_disconnect_central(void) {
  /* Only an unclaimed request can be cancelled before the host runs (including cold boot). */
  kind_t pending = CONNECT;
  if (atomic_compare_exchange_strong(&kind, &pending, IDLE)) {
    esp_timer_stop(sync_timer);
    finish(&procedure, PANIO_BLE_NOT_CONNECTED);
    if (closing) return;
  }
  if (!connecting() && link_handle == BLE_HS_CONN_HANDLE_NONE) return;
  disconnect_requested = true;
  ble_npl_eventq_put(nimble_port_get_dflt_eventq(), &disconnect_event);
}

bool panio_hal_ble_central_is_connected(void) {
  return link_handle != BLE_HS_CONN_HANDLE_NONE && !closing && !disconnect_requested;
}

/* ---- Read, write & subscribe ---- */

/* The peripheral may have changed its table, so the next use looks the characteristic up again. */
static void fail_target(int status) {
  gatt.target->handle = 0;
  finish(&procedure, error_of(status));
}

static int on_read(uint16_t link, const struct ble_gatt_error *error, struct ble_gatt_attr *value,
                   void *context) {
  (void)link, (void)context;
  if (error->status != 0) fail_target(error->status);
  else finish(&procedure, store(&gatt.sink, value->om));
  return 0;
}

static int on_written(uint16_t link, const struct ble_gatt_error *error,
                      struct ble_gatt_attr *value, void *context) {
  (void)link, (void)value, (void)context;
  if (error->status != 0) fail_target(error->status);
  else finish(&procedure, PANIO_BLE_OK);
  return 0;
}

/* NimBLE cuts a longer value without an error. */
static void write_value(void) {
  uint16_t handle = gatt.target->handle;
  uint16_t mtu = ble_att_mtu(link_handle);
  if (mtu < ATT_WRITE_HEADER) {
    finish(&procedure, PANIO_BLE_NOT_CONNECTED);
  } else if (gatt.len + ATT_WRITE_HEADER > mtu) {
    finish(&procedure, PANIO_BLE_BUFFER_OVERFLOW);
  } else if (gatt.with_response) {
    finish_on_error(
        ble_gattc_write_flat(link_handle, handle, gatt.data, gatt.len, on_written, NULL));
  } else {
    finish(&procedure,
           error_of(ble_gattc_write_no_rsp_flat(link_handle, handle, gatt.data, gatt.len)));
  }
}

static int on_subscribed(uint16_t link, const struct ble_gatt_error *error,
                         struct ble_gatt_attr *value, void *context) {
  (void)link, (void)value, (void)context;
  if (error->status != 0) {
    fail_target(error->status);
    return 0;
  }
  gatt.target->notifying = true;
  listen();
  return 0;
}

static int on_descriptor(uint16_t link, const struct ble_gatt_error *error, uint16_t handle,
                         const struct ble_gatt_dsc *descriptor, void *context) {
  static const uint8_t notify[] = {0x01, 0x00};
  (void)handle, (void)context;
  if (error->status == 0) {
    uint16_t uuid = ble_uuid_u16(&descriptor->uuid.u);
    if (uuid == CHARACTERISTIC_UUID) gatt.past_target = true;
    if (uuid == CCCD_UUID && !gatt.past_target) gatt.cccd = descriptor->handle;
  } else if (error->status != BLE_HS_EDONE) {
    fail_target(error->status);
  } else if (gatt.cccd == 0) {
    finish(&procedure, PANIO_BLE_IO_ERROR);
  } else {
    finish_on_error(
        ble_gattc_write_flat(link, gatt.cccd, notify, sizeof notify, on_subscribed, NULL));
  }
  return 0;
}

static void subscribe(void) {
  const target_t *target = gatt.target;
  gatt.cccd = 0;
  gatt.past_target = false;
  if (target->notifying) listen();
  else if (target->handle == target->end) finish(&procedure, PANIO_BLE_IO_ERROR);
  else
    finish_on_error(
        ble_gattc_disc_all_dscs(link_handle, target->handle, target->end, on_descriptor, NULL));
}

static void use_target(void) {
  if (kind == READ)
    finish_on_error(ble_gattc_read(link_handle, gatt.target->handle, on_read, NULL));
  else if (kind == WRITE) write_value();
  else subscribe();
}

/* ---- Discovery ---- */

static target_t *known_target(void) {
  for (uint8_t i = 0; i < MAX_TARGETS; i++) {
    target_t *target = &targets[i];
    if (target->handle != 0 && ble_uuid_cmp(&target->uuid.u, &gatt.uuid.u) == 0 &&
        ble_uuid_cmp(&target->service.u, &gatt.service.u) == 0)
      return target;
  }
  return NULL;
}

static void remember_target(uint16_t handle) {
  gatt.target = &targets[next_target];
  next_target = (next_target + 1) % MAX_TARGETS;
  *gatt.target = (target_t){
      .service = gatt.service, .uuid = gatt.uuid, .handle = handle, .end = gatt.end};
}

static int on_characteristic(uint16_t link, const struct ble_gatt_error *error,
                             const struct ble_gatt_chr *characteristic, void *context) {
  (void)link, (void)context;
  if (error->status == 0) {
    if (gatt.target == NULL) remember_target(characteristic->val_handle);
  } else if (error->status != BLE_HS_EDONE) {
    finish(&procedure, error_of(error->status));
  } else if (gatt.target == NULL) {
    finish(&procedure, PANIO_BLE_INVALID_UUID);
  } else {
    use_target();
  }
  return 0;
}

static int on_service(uint16_t link, const struct ble_gatt_error *error,
                      const struct ble_gatt_svc *service, void *context) {
  (void)context;
  if (error->status == 0) {
    if (gatt.end != 0) return 0;
    gatt.start = service->start_handle;
    gatt.end = service->end_handle;
  } else if (error->status != BLE_HS_EDONE) {
    finish(&procedure, error_of(error->status));
  } else if (gatt.end == 0) {
    finish(&procedure, PANIO_BLE_INVALID_UUID);
  } else {
    finish_on_error(ble_gattc_disc_chrs_by_uuid(link, gatt.start, gatt.end, &gatt.uuid.u,
                                                on_characteristic, NULL));
  }
  return 0;
}

static void start_gatt(void) {
  gatt.end = 0;
  gatt.target = known_target();
  if (!panio_hal_ble_central_is_connected()) finish(&procedure, PANIO_BLE_NOT_CONNECTED);
  else if (gatt.target != NULL) use_target();
  else
    finish_on_error(
        ble_gattc_disc_svc_by_uuid(link_handle, &gatt.service.u, on_service, NULL));
}

/* ---- Host ---- */

static struct ble_npl_event start_event;
static struct ble_npl_event expiry_event;
static uint16_t polls_left;

static void on_start(struct ble_npl_event *event) {
  (void)event;
  if (procedure.owner == 0) return;
  kind_t pending = CONNECT;
  if (atomic_compare_exchange_strong(&kind, &pending, CONNECTING)) start_connect();
  else if (pending == RETRY && !disconnect_requested) start_connect();
  else if (pending == SCAN) start_scan();
  else if (pending == READ || pending == WRITE || pending == SUBSCRIBE) start_gatt();
}

/* The events exist only once the peripheral HAL has set NimBLE up. */
static void start_in_host(void) {
  static bool ready;
  if (!ready) {
    ble_npl_event_init(&start_event, on_start, NULL);
    ble_npl_event_init(&disconnect_event, on_disconnect, NULL);
    ble_npl_event_init(&expiry_event, on_expiry, NULL);
    ready = true;
  }
  ble_npl_eventq_put(nimble_port_get_dflt_eventq(), &start_event);
}

static void on_notification_timer(void *context) {
  (void)context;
  ble_npl_eventq_put(nimble_port_get_dflt_eventq(), &expiry_event);
}

static void on_sync_timer(void *context) {
  (void)context;
  bool synced = ble_hs_synced();
  if (!synced && --polls_left > 0) return;
  esp_timer_stop(sync_timer);
  if (synced) start_in_host();
  else finish(&procedure, PANIO_BLE_INIT_FAILED);
}

static bool create_timers(void) {
  const esp_timer_create_args_t sync = {.callback = on_sync_timer, .name = "ble_sync"};
  const esp_timer_create_args_t expiry = {.callback = on_notification_timer, .name = "ble_notify"};
  if (sync_timer == NULL && esp_timer_create(&sync, &sync_timer) != ESP_OK) return false;
  return notification_timer != NULL || esp_timer_create(&expiry, &notification_timer) == ESP_OK;
}

static void wait_for_host(void) {
  polls_left = SYNC_POLLS;
  if (!panio_esp32_ble_start_host() || esp_timer_start_periodic(sync_timer, SYNC_POLL_US) != ESP_OK)
    finish(&procedure, PANIO_BLE_INIT_FAILED);
}

/* ---- Calls of the executor ---- */

static panio_err_t check_idle(const void *out_err) {
  if (out_err == NULL || !panio_esp32_on_radio_core()) return PANIO_ERR_INVALID;
  if (procedure.owner != 0) return PANIO_ERR_BUSY;
  return create_timers() ? PANIO_OK : PANIO_ERR_BUS;
}

static void begin(kind_t new_kind, uint8_t task_id, panio_ble_err_t *out_err) {
  uint32_t irq = panio_hal_irq_save();
  kind = new_kind;
  procedure.out_err = out_err;
  procedure.owner = (uint8_t)(task_id + 1);
  panio_hal_irq_restore(irq);
}

static void start_procedure(void) {
  if (ble_hs_synced()) start_in_host();
  else wait_for_host();
}

panio_err_t panio_hal_ble_scan_async(uint32_t duration_ms, panio_ble_scan_result_t *out_results,
                                     uint8_t cap, uint8_t *out_count, uint8_t task_id,
                                     panio_ble_err_t *out_err) {
  if (out_count == NULL || (out_results == NULL && cap > 0)) return PANIO_ERR_INVALID;
  panio_err_t err = check_idle(out_err);
  if (err != PANIO_OK) return err;
  *out_count = 0;
  scan.results = out_results;
  scan.cap = cap;
  scan.out_count = out_count;
  limit_ms = duration_ms;
  begin(SCAN, task_id, out_err);
  start_procedure();
  return PANIO_OK;
}

panio_err_t panio_hal_ble_connect_async(const uint8_t addr[6], uint8_t addr_type,
                                        uint32_t timeout_ms, uint8_t task_id,
                                        panio_ble_err_t *out_err) {
  if (addr == NULL || addr_type > BLE_ADDR_RANDOM_ID) return PANIO_ERR_INVALID;
  panio_err_t err = check_idle(out_err);
  if (err != PANIO_OK) return err;
  peer.type = addr_type;
  reverse_address(peer.val, addr);
  limit_ms = timeout_ms;
  begin(CONNECT, task_id, out_err);
  start_procedure();
  return PANIO_OK;
}

static int hex_digit(char character) {
  if (character >= '0' && character <= '9') return character - '0';
  char lower = (char)(character | 0x20);
  return lower >= 'a' && lower <= 'f' ? lower - 'a' + 10 : -1;
}

/* Accepts "180f" and 128 bits with or without dashes, like hal_esp32_ble.c. */
static bool parse_uuid(const char *text, ble_uuid_any_t *uuid) {
  uint8_t digits[32];
  uint8_t bytes[16]; /* least significant first */
  size_t count = 0;
  if (text == NULL) return false;
  for (; *text != '\0'; text++) {
    if (*text == '-') continue;
    int digit = hex_digit(*text);
    if (digit < 0 || count == sizeof digits) return false;
    digits[count++] = (uint8_t)digit;
  }
  if (count != 4 && count != sizeof digits) return false;
  for (size_t i = 0; i < count / 2; i++)
    bytes[i] = (uint8_t)(digits[count - 2 * i - 2] << 4 | digits[count - 2 * i - 1]);
  return ble_uuid_init_from_buf(uuid, bytes, count / 2) == 0;
}

static panio_err_t start_with_uuids(const char *service_uuid, const char *char_uuid) {
  if (!parse_uuid(service_uuid, &gatt.service) || !parse_uuid(char_uuid, &gatt.uuid))
    finish(&procedure, PANIO_BLE_INVALID_UUID);
  else if (!panio_hal_ble_central_is_connected()) finish(&procedure, PANIO_BLE_NOT_CONNECTED);
  else start_procedure();
  return PANIO_OK;
}

panio_err_t panio_hal_ble_gatt_read_async(const char *service_uuid, const char *char_uuid,
                                          uint8_t *buf, uint16_t cap, uint16_t *out_len,
                                          uint8_t task_id, panio_ble_err_t *out_err) {
  if (out_len == NULL || (buf == NULL && cap > 0)) return PANIO_ERR_INVALID;
  panio_err_t err = check_idle(out_err);
  if (err != PANIO_OK) return err;
  *out_len = 0;
  gatt.sink = (sink_t){.bytes = buf, .cap = cap, .out_len = out_len};
  begin(READ, task_id, out_err);
  return start_with_uuids(service_uuid, char_uuid);
}

panio_err_t panio_hal_ble_gatt_write_async(const char *service_uuid, const char *char_uuid,
                                           const uint8_t *data, uint16_t len, bool with_response,
                                           uint8_t task_id, panio_ble_err_t *out_err) {
  if (data == NULL && len > 0) return PANIO_ERR_INVALID;
  panio_err_t err = check_idle(out_err);
  if (err != PANIO_OK) return err;
  gatt.data = data;
  gatt.len = len;
  gatt.with_response = with_response;
  begin(WRITE, task_id, out_err);
  return start_with_uuids(service_uuid, char_uuid);
}

panio_err_t panio_hal_ble_gatt_subscribe_async(const char *service_uuid, const char *char_uuid,
                                               uint8_t *buf, uint16_t cap, uint16_t *out_len,
                                               uint32_t timeout_ms, uint8_t task_id,
                                               panio_ble_err_t *out_err) {
  if (out_len == NULL || (buf == NULL && cap > 0)) return PANIO_ERR_INVALID;
  panio_err_t err = check_idle(out_err);
  if (err != PANIO_OK) return err;
  if (notification.waiter.owner != 0) return PANIO_ERR_BUSY;
  *out_len = 0;
  gatt.sink = (sink_t){.bytes = buf, .cap = cap, .out_len = out_len};
  limit_ms = timeout_ms;
  begin(SUBSCRIBE, task_id, out_err);
  return start_with_uuids(service_uuid, char_uuid);
}

#else

typedef int panio_esp32_ble_central_unused_t;

#endif
