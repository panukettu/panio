/* Wi-Fi station, access point and HTTP client over the CYW43 driver and lwIP's raw TCP API.
 *
 * lwIP, the driver and the workers below run in the SDK's background context: a low-priority
 * interrupt on core 0. Calls from the executor hold its lock. */

#include "hal_rp2_internal.h"

#if defined(PANIO_USE_WIFI) && PANIO_USE_WIFI

#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "lwip/def.h"
#include "lwip/dns.h"
#include "lwip/tcp.h"
#include "panio_dhcp.h"
#include "pico/cyw43_arch.h"

#define LINK_POLL_MS 100
#define CONNECT_TIMEOUT_MS 30000
#define SCANS 3 /* a scan can miss an access point that is there */
#define MAX_SSID 32
#define MAX_PASSWORD 64

#define AP_TIMEOUT_MS 5000
#define MAX_CHANNEL 13
#define MIN_AP_PASSWORD 8
#define MAX_AP_PASSWORD 63

#define HTTP_TIMEOUT_MS 10000 /* without any progress */
#define MAX_HOST 128
#define REQUEST_PARTS 13
#define LINE_BYTES 40 /* holds a status line's code and a whole Content-Length header */
#define UNKNOWN_LENGTH UINT32_MAX

/* ---- The operation in flight ---- */

typedef enum { IDLE = 0, STARTING, JOINING, REQUESTING, STARTING_AP } phase_t;

static struct {
  volatile phase_t phase;
  uint8_t task_id;
  panio_wifi_err_t *out_err;
} operation;

static void begin(phase_t phase, uint8_t task_id, panio_wifi_err_t *out_err) {
  operation.task_id = task_id;
  operation.out_err = out_err;
  operation.phase = phase;
}

static void finish(panio_wifi_err_t err) {
  *operation.out_err = err;
  operation.phase = IDLE;
  panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = operation.task_id});
}

static bool connecting(void) {
  return operation.phase == STARTING || operation.phase == JOINING;
}

/* ---- HTTP request: a list of parts, sent as TCP has room for them ---- */

typedef struct {
  const char *text;
  size_t len;
} span_t;

typedef struct {
  span_t host;
  span_t authority; /* host and port as written */
  span_t path;
  uint16_t port;
} url_t;

static struct {
  uintptr_t serial; /* tells late DNS answers from the current one */
  struct tcp_pcb *pcb;
  bool connected;
  url_t url;
  span_t parts[REQUEST_PARTS];
  uint8_t part_count;
  uint8_t part;
  char host[MAX_HOST];
  char body_length[12];
} request;

static bool has_scheme(const char *url, const char *scheme) {
  return strncasecmp(url, scheme, strlen(scheme)) == 0;
}

/* Everything after "http://". */
static bool parse_url(const char *text, url_t *url) {
  size_t authority = strcspn(text, "/?#");
  size_t host = strcspn(text, ":/?#");
  const char *path = text + authority;
  url->authority = (span_t){text, authority};
  url->host = (span_t){text, host};
  url->path = (span_t){path, strcspn(path, "#")};
  url->port = 80;
  if (host == authority) return host > 0;
  char *end;
  unsigned long port = strtoul(text + host + 1, &end, 10);
  url->port = (uint16_t)port;
  return host > 0 && end == path && port > 0 && port <= UINT16_MAX;
}

static void add_part(const char *text, size_t len) {
  request.parts[request.part_count++] = (span_t){text, len};
}

static void add_text(const char *text) { add_part(text, strlen(text)); }

/* HTTP/1.0 keeps servers from answering in chunks. */
static void compose(panio_http_method_t method, const url_t *url, const char *body,
                    const char *content_type) {
  request.part_count = 0;
  request.part = 0;
  add_text(method == PANIO_HTTP_POST ? "POST " : "GET ");
  if (url->path.len == 0 || url->path.text[0] != '/') add_text("/");
  add_part(url->path.text, url->path.len);
  add_text(" HTTP/1.0\r\nHost: ");
  add_part(url->authority.text, url->authority.len);
  add_text("\r\nConnection: close\r\n");
  if (body != NULL) {
    lwip_itoa(request.body_length, sizeof request.body_length, (int)strlen(body));
    add_text("Content-Type: ");
    add_text(content_type != NULL ? content_type : "text/plain");
    add_text("\r\nContent-Length: ");
    add_text(request.body_length);
    add_text("\r\n");
  }
  add_text("\r\n");
  if (body != NULL) add_text(body);
}

static void send_parts(struct tcp_pcb *pcb) {
  while (request.part < request.part_count) {
    span_t *part = &request.parts[request.part];
    size_t room = tcp_sndbuf(pcb);
    uint16_t len = (uint16_t)(part->len < room ? part->len : room);
    if (part->len > 0 && len == 0) break;
    if (len > 0 && tcp_write(pcb, part->text, len, TCP_WRITE_FLAG_COPY) != ERR_OK) break;
    part->text += len;
    part->len -= len;
    if (part->len == 0) request.part++;
  }
  tcp_output(pcb);
}

/* ---- HTTP response: parsed byte by byte, since packets may split it anywhere ---- */

typedef enum { STATUS_LINE, HEADERS, BODY } response_part_t;

static struct {
  response_part_t part;
  uint16_t status;
  uint32_t content_length;
  uint32_t received; /* body bytes */
  char line[LINE_BYTES];
  uint8_t line_len; /* the rest of a longer line is dropped */
  char *rx_buf;
  uint16_t rx_cap;
  uint16_t *out_status;
  uint16_t *out_len;
} response;

static void end_status_line(void) {
  const char *code = strchr(response.line, ' ');
  response.status = has_scheme(response.line, "HTTP/") && code != NULL ? (uint16_t)atoi(code) : 0;
  response.part = HEADERS;
}

static void end_header(void) {
  static const char name[] = "Content-Length:";
  if (response.line_len == 0) {
    /* 1xx announces another response, 204 and 304 never have a body. */
    response.part = response.status >= 100 && response.status < 200 ? STATUS_LINE : BODY;
    if (response.status == 204 || response.status == 304) response.content_length = 0;
  } else if (strncasecmp(response.line, name, sizeof name - 1) == 0) {
    response.content_length = strtoul(response.line + sizeof name - 1, NULL, 10);
  }
}

static void receive_head(char byte) {
  if (byte == '\n') {
    response.line[response.line_len] = '\0';
    if (response.part == STATUS_LINE) end_status_line();
    else end_header();
    response.line_len = 0;
  } else if (byte != '\r' && response.line_len < LINE_BYTES - 1) {
    response.line[response.line_len++] = byte;
  }
}

static bool body_complete(void) {
  return response.part == BODY && response.received == response.content_length;
}

static bool body_overflows(void) { return response.received >= response.rx_cap; }

static void receive(const char *data, size_t len) {
  for (size_t i = 0; i < len && !body_complete() && !body_overflows(); i++) {
    if (response.part != BODY) {
      receive_head(data[i]);
      continue;
    }
    if (response.received < response.rx_cap - 1u) response.rx_buf[response.received] = data[i];
    response.received++;
  }
}

/* ---- HTTP connection ---- */

/* Detaches from the connection first, so that no callback reports a second result. Returns what a
 * TCP callback must return. */
static err_t end_request(panio_wifi_err_t err) {
  struct tcp_pcb *pcb = request.pcb;
  bool answered = err == PANIO_WIFI_OK || err == PANIO_WIFI_BUFFER_OVERFLOW;
  uint16_t room = (uint16_t)(response.rx_cap - 1);
  uint16_t len = (uint16_t)(response.received < room ? response.received : room);
  if (!answered) len = 0;
  response.rx_buf[len] = '\0';
  *response.out_len = len;
  *response.out_status = answered ? response.status : 0;
  request.serial++;
  request.pcb = NULL;
  finish(err);
  if (pcb == NULL) return ERR_OK;
  tcp_recv(pcb, NULL);
  tcp_sent(pcb, NULL);
  tcp_err(pcb, NULL);
  if (tcp_close(pcb) == ERR_OK) return ERR_OK;
  tcp_abort(pcb);
  return ERR_ABRT;
}

static void on_http_timeout(async_context_t *context, async_at_time_worker_t *worker) {
  (void)context, (void)worker;
  if (operation.phase == REQUESTING) end_request(PANIO_WIFI_TIMEOUT);
}

static async_at_time_worker_t http_timeout = {.do_work = on_http_timeout};

static void restart_timeout(void) {
  async_context_t *context = cyw43_arch_async_context();
  async_context_remove_at_time_worker(context, &http_timeout);
  async_context_add_at_time_worker_in_ms(context, &http_timeout, HTTP_TIMEOUT_MS);
}

static err_t on_received(void *context, struct tcp_pcb *pcb, struct pbuf *packet, err_t err) {
  (void)context, (void)err;
  /* Without a Content-Length the server ends the body by closing the connection. */
  if (packet == NULL) {
    bool complete = response.part == BODY && response.content_length == UNKNOWN_LENGTH;
    return end_request(complete ? PANIO_WIFI_OK : PANIO_WIFI_IO_ERROR);
  }
  for (const struct pbuf *part = packet; part != NULL; part = part->next)
    receive(part->payload, part->len);
  tcp_recved(pcb, packet->tot_len);
  pbuf_free(packet);
  if (response.part != STATUS_LINE && response.status == 0) return end_request(PANIO_WIFI_IO_ERROR);
  if (body_overflows()) return end_request(PANIO_WIFI_BUFFER_OVERFLOW);
  if (body_complete()) return end_request(PANIO_WIFI_OK);
  restart_timeout();
  return ERR_OK;
}

static err_t on_sent(void *context, struct tcp_pcb *pcb, uint16_t len) {
  (void)context, (void)len;
  send_parts(pcb);
  restart_timeout();
  return ERR_OK;
}

static err_t on_connected(void *context, struct tcp_pcb *pcb, err_t err) {
  (void)err;
  request.connected = true;
  return on_sent(context, pcb, 0);
}

/* lwIP has already freed the connection. */
static void on_tcp_error(void *context, err_t err) {
  (void)context, (void)err;
  request.pcb = NULL;
  end_request(request.connected ? PANIO_WIFI_IO_ERROR : PANIO_WIFI_CONNECT_FAILED);
}

static void open_connection(const ip_addr_t *address) {
  request.connected = false;
  request.pcb = tcp_new();
  if (request.pcb == NULL) {
    end_request(PANIO_WIFI_IO_ERROR);
    return;
  }
  tcp_recv(request.pcb, on_received);
  tcp_sent(request.pcb, on_sent);
  tcp_err(request.pcb, on_tcp_error);
  if (tcp_connect(request.pcb, address, request.url.port, on_connected) != ERR_OK)
    end_request(PANIO_WIFI_CONNECT_FAILED);
}

static void on_resolved(const char *name, const ip_addr_t *address, void *serial) {
  (void)name;
  if ((uintptr_t)serial != request.serial) return;
  if (address == NULL) end_request(PANIO_WIFI_DNS_FAILED);
  else open_connection(address);
}

/* Numeric addresses resolve at once. */
static void resolve(void) {
  ip_addr_t address;
  if (request.url.host.len >= sizeof request.host) {
    end_request(PANIO_WIFI_DNS_FAILED);
    return;
  }
  memcpy(request.host, request.url.host.text, request.url.host.len);
  request.host[request.url.host.len] = '\0';
  err_t err = dns_gethostbyname(request.host, &address, on_resolved, (void *)request.serial);
  if (err == ERR_OK) open_connection(&address);
  else if (err != ERR_INPROGRESS) end_request(PANIO_WIFI_DNS_FAILED);
}

/* ---- Station ---- */

static struct {
  const char *ssid;
  const char *password;
  absolute_time_t deadline;
  uint8_t scans_left;
  volatile bool linked; /* joined and holding an address */
  bool power_save_disabled;
} station;

static void apply_power_save(void) {
  bool enabled = !station.power_save_disabled;
  cyw43_wifi_pm(&cyw43_state, enabled ? CYW43_DEFAULT_PM : CYW43_NONE_PM);
}

void panio_hal_wifi_set_power_save(bool enabled) {
  if (cyw43_arch_async_context() == NULL) {
    station.power_save_disabled = !enabled;
    return;
  }
  cyw43_arch_lwip_begin();
  station.power_save_disabled = !enabled;
  if (cyw43_state.itf_state != 0) apply_power_save();
  cyw43_arch_lwip_end();
}

static void leave(void) {
  if (operation.phase == REQUESTING) end_request(PANIO_WIFI_DISCONNECTED);
  if (station.linked) panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_WIFI, .arg0 = 0});
  station.linked = false;
  cyw43_arch_disable_sta_mode();
}

static void join(void) {
  bool open = station.password[0] == '\0';
  int err = cyw43_arch_wifi_connect_async(station.ssid, open ? NULL : station.password,
                                          open ? CYW43_AUTH_OPEN : CYW43_AUTH_WPA2_MIXED_PSK);
  operation.phase = JOINING;
  station.scans_left--;
  if (err != 0) finish(PANIO_WIFI_IO_ERROR);
}

/* The driver reports a link that went down while joining when the access point sent the station
 * away, which is how most of them answer a wrong password. */
static void continue_join(int status) {
  if (operation.phase == STARTING || (status == CYW43_LINK_NONET && station.scans_left > 0)) join();
  else if (status == CYW43_LINK_NONET) finish(PANIO_WIFI_NOT_FOUND);
  else if (status == CYW43_LINK_BADAUTH || status == CYW43_LINK_DOWN)
    finish(PANIO_WIFI_AUTH_FAILED);
  else if (status == CYW43_LINK_FAIL) finish(PANIO_WIFI_CONNECT_FAILED);
  else if (time_reached(station.deadline)) finish(PANIO_WIFI_TIMEOUT);
}

/* Runs while connecting and connected. A lost link is given up, because the chip's firmware would
 * otherwise join again on its own. */
static void poll_link(async_context_t *context, async_at_time_worker_t *worker) {
  int status = cyw43_tcpip_link_status(&cyw43_state, CYW43_ITF_STA);
  if (station.linked) {
    if (status != CYW43_LINK_UP) leave();
  } else if (operation.phase == JOINING && status == CYW43_LINK_UP) {
    station.linked = true;
    panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_WIFI, .arg0 = 1});
    finish(PANIO_WIFI_OK);
  } else if (connecting()) {
    continue_join(status);
    if (!connecting()) leave();
  }
  if (station.linked || connecting())
    async_context_add_at_time_worker_in_ms(context, worker, LINK_POLL_MS);
}

static async_at_time_worker_t link_poll = {.do_work = poll_link};

/* The first poll joins: by then the driver has seen the events of the network just left. */
panio_err_t panio_hal_wifi_connect_async(const char *ssid, const char *password, uint8_t task_id,
                                         panio_wifi_err_t *out_err) {
  size_t ssid_len = strlen(ssid);
  if (get_core_num() != 0 || ssid_len == 0 || ssid_len > MAX_SSID) return PANIO_ERR_INVALID;
  if (strlen(password) > MAX_PASSWORD) return PANIO_ERR_INVALID;
  if (operation.phase != IDLE) return PANIO_ERR_BUSY;
  if (!panio_rp2_cyw43_init()) return PANIO_ERR_BUS;
  async_context_t *context = cyw43_arch_async_context();
  cyw43_arch_lwip_begin();
  leave();
  cyw43_arch_enable_sta_mode();
  apply_power_save();
  station.ssid = ssid;
  station.password = password;
  station.deadline = make_timeout_time_ms(CONNECT_TIMEOUT_MS);
  station.scans_left = SCANS;
  begin(STARTING, task_id, out_err);
  async_context_remove_at_time_worker(context, &link_poll);
  async_context_add_at_time_worker_in_ms(context, &link_poll, LINK_POLL_MS);
  cyw43_arch_lwip_end();
  return PANIO_OK;
}

void panio_hal_wifi_disconnect(void) {
  if (!panio_rp2_cyw43_init()) return;
  cyw43_arch_lwip_begin();
  if (connecting()) finish(PANIO_WIFI_DISCONNECTED);
  leave();
  cyw43_arch_lwip_end();
}

bool panio_hal_wifi_is_connected(void) { return station.linked; }

int8_t panio_hal_wifi_rssi(void) {
  int32_t rssi;
  if (!station.linked || cyw43_wifi_get_rssi(&cyw43_state, &rssi) != 0) return 0;
  return (int8_t)rssi;
}

const char *panio_hal_wifi_ip(void) {
  static char text[16];
  ip4_addr_t address = {0};
  if (station.linked) address = *netif_ip4_addr(&cyw43_state.netif[CYW43_ITF_STA]);
  return ip4addr_ntoa_r(&address, text, sizeof text);
}

/* ---- Access point ---- */

static absolute_time_t ap_deadline;

static bool has_ap_interface(void) {
  return (cyw43_state.itf_state & (1u << CYW43_ITF_AP)) != 0;
}

/* The drivers of older Pico SDKs leave the network interface behind. */
static void shut_down_ap(void) {
  panio_dhcp_stop();
  if (!has_ap_interface()) return;
  cyw43_arch_disable_ap_mode();
  cyw43_cb_tcpip_deinit(&cyw43_state, CYW43_ITF_AP);
}

/* A new configuration needs a stopped access point. A new interface becomes the default one, which
 * must stay the station's while that has a link. */
static bool set_up_ap(const char *ssid, const char *password, uint8_t channel) {
  shut_down_ap();
  cyw43_wifi_ap_set_channel(&cyw43_state, channel != 0 ? channel : 1);
  cyw43_arch_enable_ap_mode(ssid, password[0] != '\0' ? password : NULL, CYW43_AUTH_WPA2_AES_PSK);
  if (!has_ap_interface()) return false; /* the driver reports it nowhere else */
  apply_power_save();
  if (station.linked) netif_set_default(&cyw43_state.netif[CYW43_ITF_STA]);
  if (panio_dhcp_start(&cyw43_state.netif[CYW43_ITF_AP])) return true;
  shut_down_ap();
  return false;
}

static void poll_ap(async_context_t *context, async_at_time_worker_t *worker) {
  if (operation.phase != STARTING_AP) return;
  if (panio_hal_wifi_is_ap_active()) {
    finish(PANIO_WIFI_OK);
  } else if (time_reached(ap_deadline)) {
    shut_down_ap();
    finish(PANIO_WIFI_TIMEOUT);
  } else {
    async_context_add_at_time_worker_in_ms(context, worker, LINK_POLL_MS);
  }
}

static async_at_time_worker_t ap_poll = {.do_work = poll_ap};

/* The driver itself accepts a password that is too short for WPA2. */
static bool is_valid_ap(const char *ssid, const char *password, uint8_t channel) {
  size_t ssid_len = strlen(ssid);
  size_t password_len = strlen(password);
  if (ssid_len == 0 || ssid_len > MAX_SSID || channel > MAX_CHANNEL) return false;
  return password_len == 0 || (password_len >= MIN_AP_PASSWORD && password_len <= MAX_AP_PASSWORD);
}

panio_err_t panio_hal_wifi_start_ap_async(const char *ssid, const char *password, uint8_t channel,
                                          uint8_t task_id, panio_wifi_err_t *out_err) {
  if (get_core_num() != 0 || !is_valid_ap(ssid, password, channel)) return PANIO_ERR_INVALID;
  if (operation.phase != IDLE) return PANIO_ERR_BUSY;
  if (!panio_rp2_cyw43_init()) return PANIO_ERR_BUS;
  async_context_t *context = cyw43_arch_async_context();
  cyw43_arch_lwip_begin();
  bool ready = set_up_ap(ssid, password, channel);
  if (ready) {
    begin(STARTING_AP, task_id, out_err);
    ap_deadline = make_timeout_time_ms(AP_TIMEOUT_MS);
    async_context_remove_at_time_worker(context, &ap_poll);
    async_context_add_at_time_worker_in_ms(context, &ap_poll, 0);
  }
  cyw43_arch_lwip_end();
  return ready ? PANIO_OK : PANIO_ERR_BUS;
}

void panio_hal_wifi_stop_ap(void) {
  if (!panio_rp2_cyw43_init()) return;
  cyw43_arch_lwip_begin();
  if (operation.phase == STARTING_AP) finish(PANIO_WIFI_DISCONNECTED);
  shut_down_ap();
  cyw43_arch_lwip_end();
}

/* cyw43_wifi_link_status knows the station only. */
bool panio_hal_wifi_is_ap_active(void) {
  return cyw43_tcpip_link_status(&cyw43_state, CYW43_ITF_AP) == CYW43_LINK_UP;
}

const char *panio_hal_wifi_ap_ip(void) {
  static char text[16];
  ip4_addr_t address = {0};
  if (panio_hal_wifi_is_ap_active()) address = *netif_ip4_addr(&cyw43_state.netif[CYW43_ITF_AP]);
  return ip4addr_ntoa_r(&address, text, sizeof text);
}

/* ---- HTTP entry ---- */

static void start_request(panio_http_method_t method, const char *url, const char *body,
                          const char *content_type) {
  static const char scheme[] = "http://";
  if (!station.linked) {
    end_request(PANIO_WIFI_DISCONNECTED);
  } else if (has_scheme(url, "https://")) {
    end_request(PANIO_WIFI_TLS_UNSUPPORTED);
  } else if (!has_scheme(url, scheme) || !parse_url(url + sizeof scheme - 1, &request.url)) {
    end_request(PANIO_WIFI_IO_ERROR);
  } else {
    compose(method, &request.url, body, content_type);
    restart_timeout();
    resolve();
  }
}

panio_err_t panio_hal_wifi_http_async(panio_http_method_t method, const char *url, const char *body,
                                      const char *content_type, char *rx_buf, uint16_t rx_cap,
                                      uint16_t *out_status, uint16_t *out_len, uint8_t task_id,
                                      panio_wifi_err_t *out_err) {
  if (get_core_num() != 0) return PANIO_ERR_INVALID;
  if (operation.phase != IDLE) return PANIO_ERR_BUSY;
  if (!panio_rp2_cyw43_init()) return PANIO_ERR_BUS;
  cyw43_arch_lwip_begin();
  memset(&response, 0, sizeof response);
  response.content_length = UNKNOWN_LENGTH;
  response.rx_buf = rx_buf;
  response.rx_cap = rx_cap;
  response.out_status = out_status;
  response.out_len = out_len;
  begin(REQUESTING, task_id, out_err);
  start_request(method, url, body, content_type);
  cyw43_arch_lwip_end();
  return PANIO_OK;
}

#else

typedef int panio_rp2_wifi_unused_t;

#endif
