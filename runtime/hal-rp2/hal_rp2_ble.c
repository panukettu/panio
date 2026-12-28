/* BLE GATT server over BTstack.
 *
 * BTstack runs in the SDK's background context: a low-priority interrupt on core 0. Calls from the
 * executor hold its lock; the characteristic values are shared with IRQs masked. */

#define PANIO_BLE_RX_IMPLEMENTATION
#include "hal_rp2_internal.h"

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE

#include <string.h>

#include "ble/att_db.h"
#include "ble/att_db_util.h"
#include "ble/att_server.h"
#include "ble/sm.h"
#include "bluetooth_data_types.h"
#include "bluetooth_gatt.h"
#include "btstack_event.h"
#include "btstack_memory.h"
#include "btstack_run_loop.h"
#include "btstack_tlv.h"
#include "btstack_tlv_none.h"
#include "gap.h"
#include "hci.h"
#include "l2cap.h"
#include "pico/btstack_cyw43.h"
#include "pico/btstack_hci_transport_cyw43.h"
#include "pico/btstack_run_loop_async_context.h"
#include "pico/cyw43_arch.h"

#define MAX_CHARS 16
#define NAME_BYTES 30   /* 29 characters fill a scan response */
#define PACKET_BYTES 31 /* of advertising data */
#define ADV_INTERVAL 160 /* 100 ms */
#define NO_CHAR 0xFF

/* ---- SDK hook: cyw43_arch_init calls these in place of the SDK's own, which use flash ---- */

bool btstack_cyw43_init(async_context_t *context) {
  btstack_memory_init();
  btstack_run_loop_init(btstack_run_loop_async_context_get_instance(context));
  hci_init(hci_transport_cyw43_instance(), NULL);
  btstack_tlv_set_instance(btstack_tlv_none_init_instance(), NULL);
  return true;
}

void btstack_cyw43_deinit(async_context_t *context) {
  (void)context;
  hci_close();
  btstack_run_loop_async_context_deinit();
  btstack_run_loop_deinit();
  btstack_memory_deinit();
}

/* ---- Characteristic values ---- */

typedef struct {
  uint8_t *bytes;
  uint16_t max_len;
  uint16_t len;
  uint16_t handle;
} char_value_t;

static uint8_t storage[PANIO_BLE_VALUE_BYTES];
static char_value_t values[MAX_CHARS];
static uint8_t value_count; /* 0 when the configuration was rejected */

static void store(uint8_t char_id, const uint8_t *data, uint16_t len, bool central) {
  char_value_t *value = &values[char_id];
  uint32_t irq = panio_hal_irq_save();
  if (len > 0) memcpy(value->bytes, data, len);
  value->len = len;
  if (central) panio_ble_rx_push(char_id, data, len);
  panio_hal_irq_restore(irq);
}

uint16_t panio_hal_ble_char_read(uint8_t char_id, uint8_t *out, uint16_t cap) {
  if (char_id >= value_count) return 0;
  uint32_t irq = panio_hal_irq_save();
  uint16_t len = values[char_id].len < cap ? values[char_id].len : cap;
  if (len > 0) memcpy(out, values[char_id].bytes, len);
  panio_hal_irq_restore(irq);
  return len;
}

/* ---- Link state ---- */

static volatile hci_con_handle_t link_handle = HCI_CON_HANDLE_INVALID;
static uint32_t subscribed;    /* bit = characteristic */
static uint32_t notifications; /* waiting to be sent */

/* A write that is longer than one packet arrives in parts, followed by a commit. */
static struct {
  uint8_t char_id;
  uint16_t len;
  uint8_t bytes[PANIO_BLE_MAX_LENGTH];
} long_write = {.char_id = NO_CHAR};

static struct {
  volatile uint8_t owner; /* task_id + 1, 0 = idle */
  panio_ble_err_t *out_err;
} start;

static void finish_start(panio_ble_err_t err) {
  if (start.owner == 0) return;
  uint8_t task_id = (uint8_t)(start.owner - 1);
  *start.out_err = err;
  start.owner = 0;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = task_id});
}

static void set_link(hci_con_handle_t handle) {
  link_handle = handle;
  subscribed = 0;
  notifications = 0;
  long_write.char_id = NO_CHAR;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_BLE,
                                        .arg0 = handle != HCI_CON_HANDLE_INVALID});
}

static void send_notification(void) {
  uint8_t char_id = 0;
  if (notifications == 0) return;
  while ((notifications >> char_id & 1) == 0) char_id++;
  notifications &= notifications - 1;
  uint8_t copy[PANIO_BLE_MAX_LENGTH];
  hci_con_handle_t link = link_handle;
  uint16_t mtu = att_server_get_mtu(link);
  uint16_t limit = mtu > 3 ? mtu - 3 : 20;
  uint16_t len = panio_hal_ble_char_read(char_id, copy, limit < sizeof copy ? limit : sizeof copy);
  att_server_notify(link, values[char_id].handle, copy, len);
  if (notifications != 0) att_server_request_can_send_now_event(link_handle);
}

void panio_hal_ble_char_write(uint8_t char_id, const uint8_t *data, uint16_t len, bool notify) {
  if (char_id >= value_count) return;
  char_value_t *value = &values[char_id];
  store(char_id, data, len < value->max_len ? len : value->max_len, false);
  if (!notify || link_handle == HCI_CON_HANDLE_INVALID) return;
  cyw43_thread_enter();
  notifications |= subscribed & 1u << char_id;
  if (notifications != 0) att_server_request_can_send_now_event(link_handle);
  cyw43_thread_exit();
}

/* ---- GATT access by the central ---- */

static uint8_t char_at(uint16_t handle) {
  for (uint8_t i = 0; i < value_count; i++) {
    if (values[i].handle == handle) return i;
  }
  return NO_CHAR;
}

/* The client configuration that turns notifications on follows the value. */
static uint16_t on_read(hci_con_handle_t link, uint16_t handle, uint16_t offset, uint8_t *out,
                        uint16_t cap) {
  (void)link;
  uint8_t char_id = char_at(handle);
  if (char_id == NO_CHAR) {
    char_id = char_at((uint16_t)(handle - 1));
    if (char_id == NO_CHAR) return 0;
    return att_read_callback_handle_little_endian_16(subscribed >> char_id & 1, offset, out, cap);
  }
  uint32_t irq = panio_hal_irq_save();
  uint16_t len = att_read_callback_handle_blob(values[char_id].bytes, values[char_id].len, offset,
                                               out, cap);
  panio_hal_irq_restore(irq);
  return len;
}

static int accept_write(uint8_t char_id, const uint8_t *data, uint16_t len) {
  if (len > values[char_id].max_len) return ATT_ERROR_INVALID_ATTRIBUTE_VALUE_LENGTH;
  store(char_id, data, len, true);
  return 0;
}

static int accept_part(uint8_t char_id, uint16_t offset, const uint8_t *data, uint16_t len) {
  if (long_write.char_id != char_id) long_write.len = 0;
  if (offset != long_write.len) return ATT_ERROR_INVALID_OFFSET;
  if (offset + len > sizeof long_write.bytes) return ATT_ERROR_INVALID_ATTRIBUTE_VALUE_LENGTH;
  memcpy(&long_write.bytes[offset], data, len);
  long_write.char_id = char_id;
  long_write.len = (uint16_t)(offset + len);
  return 0;
}

static int end_long_write(uint16_t mode) {
  uint8_t char_id = long_write.char_id;
  if (char_id == NO_CHAR) return 0;
  if (mode == ATT_TRANSACTION_MODE_VALIDATE)
    return long_write.len > values[char_id].max_len ? ATT_ERROR_INVALID_ATTRIBUTE_VALUE_LENGTH : 0;
  long_write.char_id = NO_CHAR;
  if (mode == ATT_TRANSACTION_MODE_EXECUTE) accept_write(char_id, long_write.bytes, long_write.len);
  return 0;
}

static int set_subscribed(uint8_t char_id, const uint8_t *data, uint16_t len) {
  if (char_id == NO_CHAR) return ATT_ERROR_WRITE_NOT_PERMITTED;
  if (len != 2) return ATT_ERROR_INVALID_ATTRIBUTE_VALUE_LENGTH;
  bool enabled = (data[0] & GATT_CLIENT_CHARACTERISTICS_CONFIGURATION_NOTIFICATION) != 0;
  subscribed = enabled ? subscribed | 1u << char_id : subscribed & ~(1u << char_id);
  return 0;
}

static int on_write(hci_con_handle_t link, uint16_t handle, uint16_t mode, uint16_t offset,
                    uint8_t *data, uint16_t len) {
  (void)link;
  if (mode != ATT_TRANSACTION_MODE_NONE && mode != ATT_TRANSACTION_MODE_ACTIVE)
    return end_long_write(mode);
  uint8_t char_id = char_at(handle);
  if (char_id == NO_CHAR) return set_subscribed(char_at((uint16_t)(handle - 1)), data, len);
  if (mode == ATT_TRANSACTION_MODE_ACTIVE) return accept_part(char_id, offset, data, len);
  return accept_write(char_id, data, len);
}

/* ---- GATT table & advertising data ---- */

typedef struct {
  uint8_t bytes[16]; /* most significant first */
  uint8_t len;       /* 2 or 16 */
} uuid_t;

static uuid_t service_uuids[MAX_CHARS]; /* of each characteristic */
static uuid_t char_uuids[MAX_CHARS];
static char device_name[NAME_BYTES];
static uint8_t packet[PACKET_BYTES];
static uint8_t packet_len;
static uint8_t scan_response[PACKET_BYTES];
static panio_ble_err_t config_error;

static int hex_digit(char character) {
  if (character >= '0' && character <= '9') return character - '0';
  char lower = (char)(character | 0x20);
  return lower >= 'a' && lower <= 'f' ? lower - 'a' + 10 : -1;
}

/* Accepts "180f" and 128 bits with or without dashes. */
static bool parse_uuid(const char *text, uuid_t *uuid) {
  size_t count = 0;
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

static uint16_t short_uuid(const uuid_t *uuid) {
  return (uint16_t)(uuid->bytes[0] << 8 | uuid->bytes[1]);
}

static panio_ble_err_t read_config(const panio_ble_char_def_t *chars, uint8_t char_count) {
  size_t used = 0;
  if (char_count > MAX_CHARS || !ble_values_fit(chars, char_count)) return PANIO_BLE_BUFFER_OVERFLOW;
  for (uint8_t i = 0; i < char_count; i++) {
    if (!parse_uuid(chars[i].service_uuid, &service_uuids[i])) return PANIO_BLE_INVALID_UUID;
    if (!parse_uuid(chars[i].uuid, &char_uuids[i])) return PANIO_BLE_INVALID_UUID;
    values[i] = (char_value_t){.bytes = &storage[used], .max_len = chars[i].max_len};
    used += chars[i].max_len;
  }
  return PANIO_BLE_OK;
}

static bool same_service(uint8_t a, uint8_t b) {
  const uuid_t *first = &service_uuids[a];
  const uuid_t *second = &service_uuids[b];
  return first->len == second->len && memcmp(first->bytes, second->bytes, first->len) == 0;
}

static bool service_listed(uint8_t char_id) {
  for (uint8_t i = 0; i < char_id; i++) {
    if (same_service(i, char_id)) return true;
  }
  return false;
}

static void add_service(const uuid_t *uuid) {
  if (uuid->len == 2) att_db_util_add_service_uuid16(short_uuid(uuid));
  else att_db_util_add_service_uuid128(uuid->bytes);
}

static uint16_t add_characteristic(const uuid_t *uuid, uint8_t props) {
  uint16_t flags = ATT_PROPERTY_DYNAMIC;
  if (props & PANIO_BLE_PROP_READ) flags |= ATT_PROPERTY_READ;
  if (props & PANIO_BLE_PROP_WRITE)
    flags |= ATT_PROPERTY_WRITE | ATT_PROPERTY_WRITE_WITHOUT_RESPONSE;
  if (props & PANIO_BLE_PROP_NOTIFY) flags |= ATT_PROPERTY_NOTIFY;
  if (uuid->len == 2)
    return att_db_util_add_characteristic_uuid16(short_uuid(uuid), flags, ATT_SECURITY_NONE,
                                                 ATT_SECURITY_NONE, NULL, 0);
  return att_db_util_add_characteristic_uuid128(uuid->bytes, flags, ATT_SECURITY_NONE,
                                                ATT_SECURITY_NONE, NULL, 0);
}

static void build_table(const panio_ble_char_def_t *chars) {
  att_db_util_init();
  att_db_util_add_service_uuid16(ORG_BLUETOOTH_SERVICE_GENERIC_ACCESS);
  att_db_util_add_characteristic_uuid16(ORG_BLUETOOTH_CHARACTERISTIC_GAP_DEVICE_NAME,
                                        ATT_PROPERTY_READ, ATT_SECURITY_NONE, ATT_SECURITY_NONE,
                                        (uint8_t *)device_name, (uint16_t)strlen(device_name));
  for (uint8_t i = 0; i < value_count; i++) {
    if (service_listed(i)) continue;
    add_service(&service_uuids[i]);
    for (uint8_t j = i; j < value_count; j++) {
      if (same_service(i, j)) values[j].handle = add_characteristic(&char_uuids[j], chars[j].props);
    }
  }
}

/* A 128-bit UUID and the name do not fit one packet, so the name goes into the scan response. */
static void build_packets(void) {
  static const uint8_t flags[] = {2, BLUETOOTH_DATA_TYPE_FLAGS, 0x06}; /* general, LE only */
  uint8_t name_len = (uint8_t)strlen(device_name);
  memcpy(packet, flags, sizeof flags);
  packet_len = sizeof flags;
  scan_response[0] = (uint8_t)(name_len + 1);
  scan_response[1] = BLUETOOTH_DATA_TYPE_COMPLETE_LOCAL_NAME;
  memcpy(&scan_response[2], device_name, name_len);
  if (value_count == 0) return;
  const uuid_t *uuid = &service_uuids[0];
  packet[packet_len++] = (uint8_t)(uuid->len + 1);
  packet[packet_len++] = uuid->len == 2
                             ? BLUETOOTH_DATA_TYPE_INCOMPLETE_LIST_OF_16_BIT_SERVICE_CLASS_UUIDS
                             : BLUETOOTH_DATA_TYPE_INCOMPLETE_LIST_OF_128_BIT_SERVICE_CLASS_UUIDS;
  for (uint8_t i = uuid->len; i > 0; i--) packet[packet_len++] = uuid->bytes[i - 1];
}

void panio_hal_ble_configure(const char *name, const panio_ble_char_def_t *chars,
                             uint8_t char_count) {
  device_name[0] = '\0';
  strncat(device_name, name, sizeof device_name - 1);
  config_error = read_config(chars, char_count);
  value_count = config_error == PANIO_BLE_OK ? char_count : 0;
  panio_ble_rx_reset(chars, value_count);
  build_table(chars);
  build_packets();
}

/* ---- Host & advertising ---- */

/* BTstack pauses advertising while a central is connected and resumes it after a disconnect, until
 * it is disabled. */
static void advertise(void) {
  bd_addr_t undirected = {0};
  gap_advertisements_set_params(ADV_INTERVAL, ADV_INTERVAL, 0, 0, undirected, 0x07, 0);
  gap_advertisements_set_data(packet_len, packet);
  gap_scan_response_set_data((uint8_t)(scan_response[0] + 1), scan_response);
  gap_advertisements_enable(1);
}

static void on_event(uint8_t type, uint16_t channel, uint8_t *event, uint16_t size) {
  (void)channel, (void)size;
  if (type != HCI_EVENT_PACKET) return;
  switch (hci_event_packet_get_type(event)) {
    case BTSTACK_EVENT_STATE:
      if (btstack_event_state_get_state(event) == HCI_STATE_WORKING) finish_start(PANIO_BLE_OK);
      break;
    /* Links that the central role opened belong to hal_rp2_ble_central.c. */
    case ATT_EVENT_CONNECTED: {
      hci_con_handle_t handle = att_event_connected_get_handle(event);
      if (gap_get_role(handle) != HCI_ROLE_MASTER) set_link(handle);
      break;
    }
    case ATT_EVENT_DISCONNECTED:
      if (att_event_disconnected_get_handle(event) == link_handle) set_link(HCI_CON_HANDLE_INVALID);
      break;
    case ATT_EVENT_CAN_SEND_NOW:
      send_notification();
      break;
    default:
      break;
  }
}

/* Loads the Bluetooth firmware. BTSTACK_EVENT_STATE reports when the chip has started. */
static bool power_on(void) {
  static btstack_packet_callback_registration_t hci_events = {.callback = on_event};
  l2cap_init();
  sm_init();
  att_server_init(att_db_util_get_address(), on_read, on_write);
  att_server_register_packet_handler(on_event);
  hci_add_event_handler(&hci_events);
  return hci_power_control(HCI_POWER_ON) == 0;
}

static void start_advertising(void) {
  static bool attempted, ready;
  if (!attempted) {
    attempted = true;
    ready = power_on();
  }
  if (!ready) {
    finish_start(PANIO_BLE_INIT_FAILED);
    return;
  }
  advertise();
  if (hci_get_state() == HCI_STATE_WORKING) finish_start(PANIO_BLE_OK);
}

panio_err_t panio_hal_ble_start_adv_async(uint8_t task_id, panio_ble_err_t *out_err) {
  if (get_core_num() != 0) return PANIO_ERR_INVALID;
  if (start.owner != 0) return PANIO_ERR_BUSY;
  if (!panio_rp2_cyw43_init()) return PANIO_ERR_BUS;
  cyw43_thread_enter();
  start.out_err = out_err;
  start.owner = (uint8_t)(task_id + 1);
  if (config_error != PANIO_BLE_OK) finish_start(config_error);
  else start_advertising();
  cyw43_thread_exit();
  return PANIO_OK;
}

void panio_hal_ble_stop_adv(void) {
  if (!panio_rp2_cyw43_init()) return;
  cyw43_thread_enter();
  gap_advertisements_enable(0);
  cyw43_thread_exit();
}

bool panio_hal_ble_is_connected(void) { return link_handle != HCI_CON_HANDLE_INVALID; }

#else

typedef int panio_rp2_ble_unused_t;

#endif
