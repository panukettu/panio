/* BLE central over BTstack.
 *
 * Shares the host with hal_rp2_ble.c, which powers it on because L2CAP and the GATT table come
 * first. Everything runs under the lock of the SDK's background context, one procedure at a time.
 * A subscription that waits for its notification is not a procedure, so another task can write
 * meanwhile. The two roles also share the only connection. */

#include "hal_rp2_internal.h"

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL

#include <string.h>

#include "ad_parser.h"
#include "ble/gatt_client.h"
#include "bluetooth_data_types.h"
#include "bluetooth_gatt.h"
#include "btstack_event.h"
#include "btstack_run_loop.h"
#include "gap.h"
#include "hci.h"
#include "pico/cyw43_arch.h"

#define NO_TASK 0xFF /* the peripheral HAL wakes nobody for it */
#define ACTIVE_SCAN 1
#define SCAN_INTERVAL 48 /* 30 ms, listening all the time */
#define MAX_TARGETS 4
#define ATT_WRITE_HEADER 3

typedef enum { SCAN, CONNECT, READ, WRITE, SUBSCRIBE } kind_t;
typedef enum { FIND_SERVICE, FIND_CHARACTERISTIC, USE } step_t;

typedef struct {
  volatile uint8_t owner; /* task_id + 1, 0 = idle */
  panio_ble_err_t *out_err;
} waiter_t;

typedef struct {
  uint8_t *bytes;
  uint16_t cap;
  uint16_t *out_len;
} sink_t;

typedef struct {
  uint8_t bytes[16]; /* most significant first */
  uint8_t len;       /* 2 or 16 */
} uuid_t;

/* A characteristic of the connected peripheral. */
typedef struct {
  uuid_t service;
  uuid_t uuid;
  gatt_client_characteristic_t characteristic; /* value_handle 0 = unused */
  bool notifying;
} target_t;

static waiter_t procedure;
static kind_t kind;
static uint32_t limit_ms; /* scan duration or timeout */

static struct {
  panio_ble_scan_result_t *results;
  uint8_t cap;
  uint8_t *out_count;
} scan;

static struct {
  uuid_t service;
  uuid_t uuid;
  sink_t sink;
  const uint8_t *data;
  uint16_t len;
  bool with_response;
  step_t step;
  bool service_found;
  gatt_client_service_t range;
  target_t *target;
  panio_ble_err_t result;
} gatt;

static struct {
  waiter_t waiter;
  sink_t sink;
  gatt_client_notification_t listener;
} notification;

static target_t targets[MAX_TARGETS];
static uint8_t next_target;
static bd_addr_t peer;
static bd_addr_type_t peer_type;
static volatile hci_con_handle_t link_handle = HCI_CON_HANDLE_INVALID;
static volatile bool closing;
static bool attempting; /* BTstack will report the end of a connection attempt */
static btstack_timer_source_t procedure_timer;
static btstack_timer_source_t notification_timer;

/* ---- Completion ---- */

static void finish(waiter_t *waiter, panio_ble_err_t err) {
  if (waiter->owner == 0) return;
  uint8_t task_id = (uint8_t)(waiter->owner - 1);
  *waiter->out_err = err;
  waiter->owner = 0;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
}

/* Of a BTstack call. ATT errors reuse the same numbers. */
static panio_ble_err_t error_of(uint8_t status) {
  switch (status) {
    case ERROR_CODE_SUCCESS:
      return PANIO_BLE_OK;
    case ERROR_CODE_UNKNOWN_CONNECTION_IDENTIFIER:
      return PANIO_BLE_NOT_CONNECTED;
    case BTSTACK_MEMORY_ALLOC_FAILED:
    case ERROR_CODE_MEMORY_CAPACITY_EXCEEDED:
    case ERROR_CODE_COMMAND_DISALLOWED:
    case GATT_CLIENT_BUSY:
    case GATT_CLIENT_IN_WRONG_STATE:
      return PANIO_BLE_BUSY;
    default:
      return PANIO_BLE_IO_ERROR;
  }
}

static void finish_on_error(uint8_t status) {
  if (status != ERROR_CODE_SUCCESS) finish(&procedure, error_of(status));
}

static bool connecting(void) { return procedure.owner != 0 && kind == CONNECT; }

static panio_ble_err_t store(const sink_t *sink, const uint8_t *value, uint16_t len) {
  uint16_t copied = len < sink->cap ? len : sink->cap;
  if (copied > 0) memcpy(sink->bytes, value, copied);
  *sink->out_len = copied;
  return copied < len ? PANIO_BLE_BUFFER_OVERFLOW : PANIO_BLE_OK;
}

/* BTstack compares times as signed 32-bit numbers. Longer limits, 24 days, never expire. */
static void start_timer(btstack_timer_source_t *timer,
                        void (*on_expiry)(btstack_timer_source_t *)) {
  btstack_run_loop_remove_timer(timer);
  if (limit_ms >= INT32_MAX) return;
  btstack_run_loop_set_timer_handler(timer, on_expiry);
  btstack_run_loop_set_timer(timer, limit_ms);
  btstack_run_loop_add_timer(timer);
}

/* ---- Scan ---- */

static panio_ble_scan_result_t *result_of(const bd_addr_t address, uint8_t type) {
  uint8_t count = *scan.out_count;
  for (uint8_t i = 0; i < count; i++) {
    panio_ble_scan_result_t *known = &scan.results[i];
    if (known->addr_type == type && memcmp(known->addr, address, sizeof known->addr) == 0)
      return known;
  }
  if (count == scan.cap) return NULL;
  panio_ble_scan_result_t *added = &scan.results[count];
  *added = (panio_ble_scan_result_t){.addr_type = type};
  memcpy(added->addr, address, sizeof added->addr);
  *scan.out_count = count + 1;
  return added;
}

/* A shortened name never replaces a complete one. */
static void copy_name(panio_ble_scan_result_t *result, const uint8_t *data, uint8_t len) {
  ad_context_t field;
  ad_iterator_init(&field, len, data);
  for (; ad_iterator_has_more(&field); ad_iterator_next(&field)) {
    uint8_t type = ad_iterator_get_data_type(&field);
    bool complete = type == BLUETOOTH_DATA_TYPE_COMPLETE_LOCAL_NAME;
    bool shortened = type == BLUETOOTH_DATA_TYPE_SHORTENED_LOCAL_NAME && result->name[0] == '\0';
    if (!complete && !shortened) continue;
    uint8_t size = ad_iterator_get_data_len(&field);
    if (size >= sizeof result->name) size = sizeof result->name - 1;
    memcpy(result->name, ad_iterator_get_data(&field), size);
    result->name[size] = '\0';
  }
}

static void on_report(const uint8_t *event) {
  bd_addr_t address;
  if (procedure.owner == 0 || kind != SCAN) return;
  gap_event_advertising_report_get_address(event, address);
  panio_ble_scan_result_t *result =
      result_of(address, gap_event_advertising_report_get_address_type(event));
  if (result == NULL) return;
  result->rssi = gap_event_advertising_report_get_rssi(event);
  copy_name(result, gap_event_advertising_report_get_data(event),
            gap_event_advertising_report_get_data_length(event));
}

static void on_scan_end(btstack_timer_source_t *timer) {
  (void)timer;
  gap_stop_scan();
  finish(&procedure, PANIO_BLE_OK);
}

/* Names often come only in the scan response, which an active scan asks for. */
static void start_scan(void) {
  gap_set_scan_parameters(ACTIVE_SCAN, SCAN_INTERVAL, SCAN_INTERVAL);
  gap_start_scan();
  start_timer(&procedure_timer, on_scan_end);
}

/* ---- Notifications ---- */

static void on_gatt_event(uint8_t type, uint16_t channel, uint8_t *event, uint16_t size);

static void stop_listening(panio_ble_err_t err) {
  if (notification.waiter.owner == 0) return;
  btstack_run_loop_remove_timer(&notification_timer);
  gatt_client_stop_listening_for_characteristic_value_updates(&notification.listener);
  finish(&notification.waiter, err);
}

static void on_notification_timeout(btstack_timer_source_t *timer) {
  (void)timer;
  stop_listening(PANIO_BLE_IO_ERROR);
}

static void listen(void) {
  notification.sink = gatt.sink;
  notification.waiter.out_err = procedure.out_err;
  notification.waiter.owner = procedure.owner;
  procedure.owner = 0;
  gatt_client_listen_for_characteristic_value_updates(&notification.listener, on_gatt_event,
                                                      link_handle, &gatt.target->characteristic);
  start_timer(&notification_timer, on_notification_timeout);
}

static void on_notification(const uint8_t *event) {
  if (notification.waiter.owner == 0) return;
  stop_listening(store(&notification.sink, gatt_event_notification_get_value(event),
                       gatt_event_notification_get_value_length(event)));
}

/* ---- Link ---- */

/* BTstack then reports the connection as failed. */
static void on_connect_timeout(btstack_timer_source_t *timer) {
  (void)timer;
  gap_connect_cancel();
}

/* While the previous link closes, on_disconnected starts the connection. */
static void start_connect(void) {
  if (link_handle != HCI_CON_HANDLE_INVALID) {
    if (!closing) finish(&procedure, PANIO_BLE_BUSY);
    return;
  }
  uint8_t status = gap_connect(peer, peer_type);
  attempting = status == ERROR_CODE_SUCCESS;
  if (attempting) start_timer(&procedure_timer, on_connect_timeout);
  finish_on_error(status);
}

static void connect_later(void *context) {
  (void)context;
  if (connecting() && !attempting) start_connect();
}

static void on_connection(const uint8_t *event) {
  if (gap_subevent_le_connection_complete_get_role(event) != HCI_ROLE_MASTER) return;
  attempting = false;
  btstack_run_loop_remove_timer(&procedure_timer);
  if (gap_subevent_le_connection_complete_get_status(event) != ERROR_CODE_SUCCESS) {
    finish(&procedure, PANIO_BLE_NOT_CONNECTED);
    return;
  }
  closing = false;
  link_handle = gap_subevent_le_connection_complete_get_connection_handle(event);
  finish(&procedure, PANIO_BLE_OK);
}

/* BTstack frees the only connection after this event, so the next one has to wait for that. */
static void on_disconnected(void) {
  static btstack_context_callback_registration_t retry = {.callback = connect_later};
  link_handle = HCI_CON_HANDLE_INVALID;
  closing = false;
  memset(targets, 0, sizeof targets);
  stop_listening(PANIO_BLE_NOT_CONNECTED);
  if (kind == CONNECT) btstack_run_loop_execute_on_main_thread(&retry);
  else if (kind != SCAN) finish(&procedure, PANIO_BLE_NOT_CONNECTED);
}

static void on_disconnection(const uint8_t *event) {
  if (hci_event_disconnection_complete_get_connection_handle(event) != link_handle) return;
  if (hci_event_disconnection_complete_get_status(event) == ERROR_CODE_SUCCESS) {
    on_disconnected();
    return;
  }
  closing = false;
  if (connecting()) finish(&procedure, PANIO_BLE_IO_ERROR);
}

/* A cancelled attempt ends with its event. Before BTstack has one, the connect ends here. */
static void cancel_connect(void) {
  if (attempting) gap_connect_cancel();
  else if (connecting()) finish(&procedure, PANIO_BLE_NOT_CONNECTED);
}

void panio_hal_ble_disconnect_central(void) {
  if (link_handle == HCI_CON_HANDLE_INVALID && procedure.owner == 0) return;
  cyw43_thread_enter();
  if (link_handle == HCI_CON_HANDLE_INVALID) cancel_connect();
  else if (!closing) closing = gap_disconnect(link_handle) == ERROR_CODE_SUCCESS;
  cyw43_thread_exit();
}

bool panio_hal_ble_central_is_connected(void) {
  return link_handle != HCI_CON_HANDLE_INVALID && !closing;
}

/* ---- Read, write & subscribe ---- */

static void on_can_write(void *context) {
  (void)context;
  finish(&procedure,
         error_of(gatt_client_write_value_of_characteristic_without_response(
             link_handle, gatt.target->characteristic.value_handle, gatt.len,
             (uint8_t *)gatt.data)));
}

/* BTstack copies a longer value past the end of its packet. Until the MTU is exchanged, it returns
 * GATT_CLIENT_IN_WRONG_STATE along with the default. */
static void write_value(void) {
  static btstack_context_callback_registration_t can_write = {.callback = on_can_write};
  uint16_t mtu;
  uint8_t status = gatt_client_get_mtu(link_handle, &mtu);
  if (status != ERROR_CODE_SUCCESS && status != GATT_CLIENT_IN_WRONG_STATE) {
    finish(&procedure, error_of(status));
  } else if (gatt.len + ATT_WRITE_HEADER > mtu) {
    finish(&procedure, PANIO_BLE_BUFFER_OVERFLOW);
  } else if (gatt.with_response) {
    finish_on_error(gatt_client_write_value_of_characteristic(
        on_gatt_event, link_handle, gatt.target->characteristic.value_handle, gatt.len,
        (uint8_t *)gatt.data));
  } else {
    finish_on_error(gatt_client_request_to_write_without_response(&can_write, link_handle));
  }
}

static void subscribe(void) {
  if (gatt.target->notifying) listen();
  else
    finish_on_error(gatt_client_write_client_characteristic_configuration(
        on_gatt_event, link_handle, &gatt.target->characteristic,
        GATT_CLIENT_CHARACTERISTICS_CONFIGURATION_NOTIFICATION));
}

static void use_target(void) {
  gatt.step = USE;
  if (kind == READ)
    finish_on_error(gatt_client_read_value_of_characteristic(on_gatt_event, link_handle,
                                                             &gatt.target->characteristic));
  else if (kind == WRITE) write_value();
  else subscribe();
}

/* ---- Discovery ---- */

static uint16_t short_uuid(const uuid_t *uuid) {
  return (uint16_t)(uuid->bytes[0] << 8 | uuid->bytes[1]);
}

static bool same_uuid(const uuid_t *a, const uuid_t *b) {
  return a->len == b->len && memcmp(a->bytes, b->bytes, a->len) == 0;
}

static target_t *known_target(void) {
  for (uint8_t i = 0; i < MAX_TARGETS; i++) {
    target_t *target = &targets[i];
    if (target->characteristic.value_handle != 0 && same_uuid(&target->uuid, &gatt.uuid) &&
        same_uuid(&target->service, &gatt.service))
      return target;
  }
  return NULL;
}

static void remember_target(const uint8_t *event) {
  if (gatt.target != NULL) return;
  gatt.target = &targets[next_target];
  next_target = (next_target + 1) % MAX_TARGETS;
  *gatt.target = (target_t){.service = gatt.service, .uuid = gatt.uuid};
  gatt_event_characteristic_query_result_get_characteristic(event, &gatt.target->characteristic);
}

static void find_service(void) {
  gatt.step = FIND_SERVICE;
  gatt.service_found = false;
  finish_on_error(gatt.service.len == 2
                      ? gatt_client_discover_primary_services_by_uuid16(
                            on_gatt_event, link_handle, short_uuid(&gatt.service))
                      : gatt_client_discover_primary_services_by_uuid128(
                            on_gatt_event, link_handle, gatt.service.bytes));
}

static void find_characteristic(void) {
  gatt.step = FIND_CHARACTERISTIC;
  finish_on_error(gatt.uuid.len == 2
                      ? gatt_client_discover_characteristics_for_service_by_uuid16(
                            on_gatt_event, link_handle, &gatt.range, short_uuid(&gatt.uuid))
                      : gatt_client_discover_characteristics_for_service_by_uuid128(
                            on_gatt_event, link_handle, &gatt.range, gatt.uuid.bytes));
}

static void on_service(const uint8_t *event) {
  if (gatt.service_found) return;
  gatt.service_found = true;
  gatt_event_service_query_result_get_service(event, &gatt.range);
}

/* The peripheral may have changed its table, so the next use looks the characteristic up again. */
static void fail_query(uint8_t att_status) {
  if (gatt.target != NULL) gatt.target->characteristic.value_handle = 0;
  finish(&procedure, att_status == ATT_ERROR_HCI_DISCONNECT_RECEIVED ? PANIO_BLE_NOT_CONNECTED
                                                                     : PANIO_BLE_IO_ERROR);
}

static void on_query_complete(uint8_t att_status) {
  if (att_status != ATT_ERROR_SUCCESS) {
    fail_query(att_status);
  } else if (gatt.step == FIND_SERVICE && gatt.service_found) {
    find_characteristic();
  } else if (gatt.step == FIND_CHARACTERISTIC && gatt.target != NULL) {
    use_target();
  } else if (gatt.step != USE) {
    finish(&procedure, PANIO_BLE_INVALID_UUID);
  } else if (kind == SUBSCRIBE) {
    gatt.target->notifying = true;
    listen();
  } else {
    finish(&procedure, gatt.result);
  }
}

static void on_gatt_event(uint8_t type, uint16_t channel, uint8_t *event, uint16_t size) {
  (void)type, (void)channel, (void)size;
  switch (hci_event_packet_get_type(event)) {
    case GATT_EVENT_SERVICE_QUERY_RESULT:
      on_service(event);
      break;
    case GATT_EVENT_CHARACTERISTIC_QUERY_RESULT:
      remember_target(event);
      break;
    case GATT_EVENT_CHARACTERISTIC_VALUE_QUERY_RESULT:
      gatt.result = store(&gatt.sink, gatt_event_characteristic_value_query_result_get_value(event),
                          gatt_event_characteristic_value_query_result_get_value_length(event));
      break;
    case GATT_EVENT_QUERY_COMPLETE:
      on_query_complete(gatt_event_query_complete_get_att_status(event));
      break;
    case GATT_EVENT_NOTIFICATION:
      on_notification(event);
      break;
    default:
      break;
  }
}

static void start_gatt(void) {
  gatt.result = PANIO_BLE_OK;
  gatt.target = known_target();
  if (!panio_hal_ble_central_is_connected()) finish(&procedure, PANIO_BLE_NOT_CONNECTED);
  else if (gatt.target != NULL) use_target();
  else find_service();
}

/* ---- Host ---- */

static void start_procedure(void) {
  if (kind == SCAN) start_scan();
  else if (kind == CONNECT) start_connect();
  else start_gatt();
}

static void on_hci_event(uint8_t type, uint16_t channel, uint8_t *event, uint16_t size) {
  (void)channel, (void)size;
  if (type != HCI_EVENT_PACKET) return;
  switch (hci_event_packet_get_type(event)) {
    case BTSTACK_EVENT_STATE:
      if (btstack_event_state_get_state(event) == HCI_STATE_WORKING && procedure.owner != 0)
        start_procedure();
      break;
    case GAP_EVENT_ADVERTISING_REPORT:
      on_report(event);
      break;
    case HCI_EVENT_META_GAP:
      if (hci_event_gap_meta_get_subevent_code(event) == GAP_SUBEVENT_LE_CONNECTION_COMPLETE)
        on_connection(event);
      break;
    case HCI_EVENT_DISCONNECTION_COMPLETE:
      on_disconnection(event);
      break;
    default:
      break;
  }
}

/* Starting the host starts advertising too, which is undone before the chip is up. The GATT client
 * registers with modules that the peripheral HAL initializes. */
static bool start_host(void) {
  static btstack_packet_callback_registration_t hci_events = {.callback = on_hci_event};
  static panio_ble_err_t ignored;
  static bool registered;
  if (hci_get_state() == HCI_STATE_OFF &&
      panio_hal_ble_start_adv_async(NO_TASK, &ignored) == PANIO_OK)
    panio_hal_ble_stop_adv();
  if (hci_get_state() == HCI_STATE_OFF) return false;
  if (registered) return true;
  registered = true;
  gatt_client_init();
  hci_add_event_handler(&hci_events);
  return true;
}

/* ---- Calls of the executor ---- */

static panio_err_t check_idle(const void *out_err) {
  if (out_err == NULL || get_core_num() != 0) return PANIO_ERR_INVALID;
  if (procedure.owner != 0) return PANIO_ERR_BUSY;
  return panio_rp2_cyw43_init() ? PANIO_OK : PANIO_ERR_BUS;
}

/* on_hci_event starts the procedure when the chip is still loading. */
static void begin(kind_t new_kind, uint8_t task_id, panio_ble_err_t *out_err) {
  cyw43_thread_enter();
  kind = new_kind;
  procedure.out_err = out_err;
  procedure.owner = (uint8_t)(task_id + 1);
  if (!start_host()) finish(&procedure, PANIO_BLE_INIT_FAILED);
  else if (hci_get_state() == HCI_STATE_WORKING) start_procedure();
  cyw43_thread_exit();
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
  return PANIO_OK;
}

panio_err_t panio_hal_ble_connect_async(const uint8_t addr[6], uint8_t addr_type,
                                        uint32_t timeout_ms, uint8_t task_id,
                                        panio_ble_err_t *out_err) {
  if (addr == NULL || addr_type > BD_ADDR_TYPE_LE_RANDOM_IDENTITY) return PANIO_ERR_INVALID;
  panio_err_t err = check_idle(out_err);
  if (err != PANIO_OK) return err;
  memcpy(peer, addr, sizeof peer);
  peer_type = (bd_addr_type_t)addr_type;
  limit_ms = timeout_ms;
  begin(CONNECT, task_id, out_err);
  return PANIO_OK;
}

static int hex_digit(char character) {
  if (character >= '0' && character <= '9') return character - '0';
  char lower = (char)(character | 0x20);
  return lower >= 'a' && lower <= 'f' ? lower - 'a' + 10 : -1;
}

/* Accepts "180f" and 128 bits with or without dashes, like hal_rp2_ble.c. */
static bool parse_uuid(const char *text, uuid_t *uuid) {
  size_t count = 0;
  if (text == NULL) return false;
  for (; *text != '\0'; text++) {
    if (*text == '-') continue;
    int digit = hex_digit(*text);
    if (digit < 0 || count == 2 * sizeof uuid->bytes) return false;
    uuid->bytes[count / 2] = (uint8_t)(uuid->bytes[count / 2] << 4 | digit);
    count++;
  }
  uuid->len = (uint8_t)(count / 2);
  return count == 4 || count == 2 * sizeof uuid->bytes;
}

/* A rejected call does not hold the lock, so it leaves alone what the callbacks share. */
static panio_err_t begin_gatt(kind_t new_kind, const char *service_uuid, const char *char_uuid,
                              uint8_t task_id, panio_ble_err_t *out_err) {
  panio_ble_err_t rejected = PANIO_BLE_OK;
  if (!parse_uuid(service_uuid, &gatt.service) || !parse_uuid(char_uuid, &gatt.uuid))
    rejected = PANIO_BLE_INVALID_UUID;
  else if (!panio_hal_ble_central_is_connected()) rejected = PANIO_BLE_NOT_CONNECTED;
  if (rejected == PANIO_BLE_OK) {
    begin(new_kind, task_id, out_err);
    return PANIO_OK;
  }
  *out_err = rejected;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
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
  return begin_gatt(READ, service_uuid, char_uuid, task_id, out_err);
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
  return begin_gatt(WRITE, service_uuid, char_uuid, task_id, out_err);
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
  return begin_gatt(SUBSCRIBE, service_uuid, char_uuid, task_id, out_err);
}

#else

typedef int panio_rp2_ble_central_unused_t;

#endif
