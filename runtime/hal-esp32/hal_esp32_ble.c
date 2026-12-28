/* BLE GATT server over NimBLE.
 *
 * The NimBLE host task answers the central; the executor shares the characteristic values with it
 * under the HAL lock. */

#define PANIO_BLE_RX_IMPLEMENTATION
#include "hal_esp32_internal.h"

#if defined(PANIO_USE_BLE) && PANIO_USE_BLE

#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "host/ble_att.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"

#define MAX_CHARS 16
#define NAME_BYTES 30 /* 29 characters fill a scan response */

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
static TaskHandle_t executor;

/* NimBLE runs on the radio core. Push directly to check acceptance before waking its executor. */
_Static_assert(CONFIG_BT_NIMBLE_PINNED_TO_CORE == 0, "NimBLE must run on core 0");

static void store(uint8_t char_id, const uint8_t *data, uint16_t len, bool central) {
  char_value_t *value = &values[char_id];
  uint32_t irq = panio_hal_irq_save();
  if (len > 0) memcpy(value->bytes, data, len);
  value->len = len;
  bool queued = central && panio_ble_rx_push(char_id, data, len);
  panio_hal_irq_restore(irq);
  if (queued) xTaskNotifyGive(executor);
}

static uint16_t load(const char_value_t *value, uint8_t *out, uint16_t cap) {
  uint32_t irq = panio_hal_irq_save();
  uint16_t len = value->len < cap ? value->len : cap;
  if (len > 0) memcpy(out, value->bytes, len);
  panio_hal_irq_restore(irq);
  return len;
}

uint16_t panio_hal_ble_char_read(uint8_t char_id, uint8_t *out, uint16_t cap) {
  return char_id < value_count ? load(&values[char_id], out, cap) : 0;
}

/* ---- GATT access by the central, in the NimBLE host task ---- */

static int answer_read(const char_value_t *value, struct os_mbuf *reply) {
  uint8_t copy[PANIO_BLE_MAX_LENGTH];
  uint16_t len = load(value, copy, sizeof copy);
  return os_mbuf_append(reply, copy, len) == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static int accept_write(uint8_t char_id, const struct os_mbuf *data) {
  uint8_t copy[PANIO_BLE_MAX_LENGTH];
  uint16_t len;
  if (OS_MBUF_PKTLEN(data) > values[char_id].max_len) return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
  if (ble_hs_mbuf_to_flat(data, copy, sizeof copy, &len) != 0) return BLE_ATT_ERR_UNLIKELY;
  store(char_id, copy, len, true);
  return 0;
}

static int on_access(uint16_t link, uint16_t handle, struct ble_gatt_access_ctxt *access,
                     void *context) {
  (void)link, (void)handle;
  uint8_t char_id = (uint8_t)(uintptr_t)context;
  if (access->op == BLE_GATT_ACCESS_OP_WRITE_CHR) return accept_write(char_id, access->om);
  return answer_read(&values[char_id], access->om);
}

/* ---- GATT table ---- */

static ble_uuid_any_t service_uuids[MAX_CHARS]; /* of each characteristic */
static ble_uuid_any_t char_uuids[MAX_CHARS];
static struct ble_gatt_svc_def services[MAX_CHARS + 1];        /* an empty entry ends the table */
static struct ble_gatt_chr_def characteristics[2 * MAX_CHARS]; /* and the list of every service */
static char device_name[NAME_BYTES];
static panio_ble_err_t config_error;

static int hex_digit(char character) {
  if (character >= '0' && character <= '9') return character - '0';
  char lower = (char)(character | 0x20);
  return lower >= 'a' && lower <= 'f' ? lower - 'a' + 10 : -1;
}

/* Accepts "180f" and 128 bits with or without dashes. */
static bool parse_uuid(const char *text, ble_uuid_any_t *uuid) {
  uint8_t digits[32];
  uint8_t bytes[16]; /* least significant first */
  size_t count = 0;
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
  return ble_uuid_cmp(&service_uuids[a].u, &service_uuids[b].u) == 0;
}

static bool service_listed(uint8_t char_id) {
  for (uint8_t i = 0; i < char_id; i++) {
    if (same_service(i, char_id)) return true;
  }
  return false;
}

static struct ble_gatt_chr_def characteristic(uint8_t char_id, uint8_t props) {
  ble_gatt_chr_flags flags = 0;
  if (props & PANIO_BLE_PROP_READ) flags |= BLE_GATT_CHR_F_READ;
  if (props & PANIO_BLE_PROP_WRITE) flags |= BLE_GATT_CHR_F_WRITE | BLE_GATT_CHR_F_WRITE_NO_RSP;
  if (props & PANIO_BLE_PROP_NOTIFY) flags |= BLE_GATT_CHR_F_NOTIFY;
  return (struct ble_gatt_chr_def){
      .uuid = &char_uuids[char_id].u,
      .access_cb = on_access,
      .arg = (void *)(uintptr_t)char_id,
      .flags = flags,
      .val_handle = &values[char_id].handle,
  };
}

/* The first service is that of the first characteristic. */
static void build_table(const panio_ble_char_def_t *chars) {
  struct ble_gatt_svc_def *service = services;
  struct ble_gatt_chr_def *next = characteristics;
  for (uint8_t i = 0; i < value_count; i++) {
    if (service_listed(i)) continue;
    *service++ = (struct ble_gatt_svc_def){.type = BLE_GATT_SVC_TYPE_PRIMARY,
                                           .uuid = &service_uuids[i].u,
                                           .characteristics = next};
    for (uint8_t j = i; j < value_count; j++) {
      if (same_service(i, j)) *next++ = characteristic(j, chars[j].props);
    }
    next++;
  }
}

void panio_hal_ble_configure(const char *name, const panio_ble_char_def_t *chars,
                             uint8_t char_count) {
  strlcpy(device_name, name, sizeof device_name);
  config_error = read_config(chars, char_count);
  value_count = config_error == PANIO_BLE_OK ? char_count : 0;
  panio_ble_rx_reset(chars, value_count);
  build_table(chars);
}

/* ---- Link & advertising ---- */

static volatile uint16_t link_handle = BLE_HS_CONN_HANDLE_NONE;
static volatile uint32_t subscribed; /* bit = characteristic */
static volatile bool advertising_wanted;
static volatile bool synced;
static uint8_t own_address_type;

static struct {
  volatile uint8_t owner; /* task_id + 1, 0 = idle */
  panio_ble_err_t *out_err;
} start;

static void finish_start(panio_ble_err_t err) {
  uint32_t irq = panio_hal_irq_save();
  uint8_t owner = start.owner;
  if (owner != 0) *start.out_err = err;
  start.owner = 0;
  panio_hal_irq_restore(irq);
  if (owner == 0) return;
  panio_esp32_push(
      0, (panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = (uint8_t)(owner - 1)});
}

static int on_gap_event(struct ble_gap_event *event, void *context);

/* A 128-bit UUID and the name do not fit one packet, so the name goes into the scan response. */
static int set_advertising_data(void) {
  struct ble_hs_adv_fields packet = {.flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP};
  struct ble_hs_adv_fields response = {.name = (const uint8_t *)device_name,
                                       .name_len = (uint8_t)strlen(device_name),
                                       .name_is_complete = 1};
  bool only_service = services[1].type == BLE_GATT_SVC_TYPE_END;
  if (value_count > 0 && service_uuids[0].u.type == BLE_UUID_TYPE_16) {
    packet.uuids16 = &service_uuids[0].u16;
    packet.num_uuids16 = 1;
    packet.uuids16_is_complete = only_service;
  } else if (value_count > 0) {
    packet.uuids128 = &service_uuids[0].u128;
    packet.num_uuids128 = 1;
    packet.uuids128_is_complete = only_service;
  }
  int rc = ble_gap_adv_set_fields(&packet);
  return rc == 0 ? ble_gap_adv_rsp_set_fields(&response) : rc;
}

/* Does nothing while advertising, when NimBLE refuses new data, or while a central is connected: its
 * disconnect calls this again. */
static panio_ble_err_t advertise(void) {
  struct ble_gap_adv_params params = {.conn_mode = BLE_GAP_CONN_MODE_UND,
                                      .disc_mode = BLE_GAP_DISC_MODE_GEN};
  if (!advertising_wanted || link_handle != BLE_HS_CONN_HANDLE_NONE || ble_gap_adv_active())
    return PANIO_BLE_OK;
  int rc = set_advertising_data();
  if (rc == 0)
    rc = ble_gap_adv_start(own_address_type, NULL, BLE_HS_FOREVER, &params, on_gap_event, NULL);
  return rc == 0 || rc == BLE_HS_EALREADY ? PANIO_BLE_OK : PANIO_BLE_IO_ERROR;
}

static void set_link(uint16_t handle) {
  link_handle = handle;
  subscribed = 0;
  panio_esp32_push(0, (panio_isr_event_t){.type = PANIO_EVENT_BLE,
                                          .arg0 = handle != BLE_HS_CONN_HANDLE_NONE});
}

static void set_subscribed(uint16_t handle, bool enabled) {
  for (uint8_t i = 0; i < value_count; i++) {
    if (values[i].handle != handle) continue;
    subscribed = enabled ? subscribed | 1u << i : subscribed & ~(1u << i);
  }
}

static int on_gap_event(struct ble_gap_event *event, void *context) {
  (void)context;
  switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
      if (event->connect.status == 0) set_link(event->connect.conn_handle);
      else advertise();
      break;
    case BLE_GAP_EVENT_DISCONNECT:
      set_link(BLE_HS_CONN_HANDLE_NONE);
      advertise();
      break;
    case BLE_GAP_EVENT_SUBSCRIBE:
      set_subscribed(event->subscribe.attr_handle, event->subscribe.cur_notify);
      break;
    default:
      break;
  }
  return 0;
}

void panio_hal_ble_char_write(uint8_t char_id, const uint8_t *data, uint16_t len, bool notify) {
  if (char_id >= value_count) return;
  char_value_t *value = &values[char_id];
  if (len > value->max_len) len = value->max_len;
  store(char_id, data, len, false);
  if (!notify || (subscribed >> char_id & 1) == 0) return;
  uint16_t link = link_handle;
  uint16_t mtu = ble_att_mtu(link);
  uint16_t limit = mtu > 3 ? mtu - 3 : 20;
  if (len > limit) len = limit;
  struct os_mbuf *packet = ble_hs_mbuf_from_flat(data, len);
  if (packet != NULL) ble_gatts_notify_custom(link, value->handle, packet);
}

/* ---- Host ---- */

/* Also runs after the host has recovered from a controller failure. */
static void on_sync(void) {
  bool addressed =
      ble_hs_util_ensure_addr(0) == 0 && ble_hs_id_infer_auto(0, &own_address_type) == 0;
  synced = addressed;
  finish_start(addressed ? advertise() : PANIO_BLE_INIT_FAILED);
}

static void host_task(void *context) {
  (void)context;
  nimble_port_run();
  nimble_port_freertos_deinit();
}

static bool init_host(void) {
  executor = xTaskGetCurrentTaskHandle();
  if (panio_esp32_nvs_init() != ESP_OK || nimble_port_init() != ESP_OK) return false;
  ble_hs_cfg.sync_cb = on_sync;
  ble_svc_gap_init();
  ble_svc_gatt_init();
  if (ble_gatts_count_cfg(services) != 0 || ble_gatts_add_svcs(services) != 0) return false;
  if (ble_svc_gap_device_name_set(device_name) != 0) return false;
  nimble_port_freertos_init(host_task);
  return true;
}

static bool host_ready(void) {
  static bool attempted, ready;
  if (!attempted) {
    attempted = true;
    ready = init_host();
  }
  return ready;
}

#if defined(PANIO_USE_BLE_CENTRAL) && PANIO_USE_BLE_CENTRAL
bool panio_esp32_ble_start_host(void) {
  return config_error == PANIO_BLE_OK && host_ready();
}
#endif

/* The start that brings up the host is finished by on_sync, maybe before host_ready returns. */
panio_err_t panio_hal_ble_start_adv_async(uint8_t task_id, panio_ble_err_t *out_err) {
  if (!panio_esp32_on_radio_core()) return PANIO_ERR_INVALID;
  if (start.owner != 0) return PANIO_ERR_BUSY;
  start.out_err = out_err;
  start.owner = (uint8_t)(task_id + 1);
  advertising_wanted = true;
  bool was_synced = synced;
  if (config_error != PANIO_BLE_OK) finish_start(config_error);
  else if (!host_ready()) finish_start(PANIO_BLE_INIT_FAILED);
  else if (was_synced) finish_start(advertise());
  return PANIO_OK;
}

void panio_hal_ble_stop_adv(void) {
  advertising_wanted = false;
  if (synced) ble_gap_adv_stop();
}

bool panio_hal_ble_is_connected(void) { return link_handle != BLE_HS_CONN_HANDLE_NONE; }

#else

typedef int panio_esp32_ble_unused_t;

#endif
