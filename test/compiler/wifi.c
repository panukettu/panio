/* Wi-Fi link and HTTP client on a picow. */
#include "harness.h"

static void check_join(panio_rt_t *rt) {
  /* The HAL itself is busy, then the access point refuses the password. */
  static panio_wifi_err_t foreign;
  CHECK(panio_hal_wifi_connect_async("other", "", PANIO_MAX_TASKS - 1, &foreign) == PANIO_OK);
  mock.wifi.connect_result = PANIO_WIFI_AUTH_FAILED;
  mock_run_for(rt, 5);
  CHECK_LOG("busy ");
  mock_run_for(rt, 10);
  CHECK_LOG("auth_failed ");
  CHECK(strcmp(mock.wifi.ssid, "home") == 0 && strcmp(mock.wifi.password, "secret-7") == 0);
  mock.wifi.connect_result = PANIO_WIFI_OK;
  mock_run_for(rt, 10);
  CHECK_LOG("up 192.168.4.2 -50 192.168.4.2 -50 true ");
}

static void check_requests(panio_rt_t *rt) {
  mock_run_for(rt, 10);
  CHECK_LOG("a 200 2 ");
  CHECK(mock.wifi.method == PANIO_HTTP_GET);
  CHECK(strcmp(mock.wifi.url, "http://api.local/a?page=7") == 0);
  CHECK(mock.wifi.body[0] == '\0' && mock.wifi.content_type[0] == '\0');
  mock.wifi.http_body = "12345678";
  mock_run_for(rt, 11);
  CHECK_LOG("created ");
  CHECK(mock.wifi.method == PANIO_HTTP_POST);
  CHECK(strcmp(mock.wifi.url, "http://api.local/v1") == 0);
  CHECK(strcmp(mock.wifi.body,
               "{\"rssi\":-50,\"note\":\"a body longer than the 64 bytes that log() can format\"}") == 0);
  CHECK(strcmp(mock.wifi.content_type, "text/plain") == 0);
}

static void check_overflow_and_loss(panio_rt_t *rt) {
  mock.wifi.http_body = "123456789";
  mock_run_for(rt, 20);
  CHECK_LOG("a-path-longer-than-the-url-buffer buffer_overflow b buffer_overflow c disconnected down ");
  CHECK(strcmp(mock.wifi.url, "http://api.local/c?page=7") == 0);
}

/* A request in flight owns the buffers, so a second operation fails without touching them. */
static void check_busy(panio_rt_t *rt) {
  mock_run_for(rt, 100 - mock.now_ms);
  mock_run_for(rt, 5);
  CHECK_LOG(" second disconnected");
  CHECK(strcmp(mock.wifi.ssid, "home") == 0);
  CHECK(strcmp(mock.wifi.url, "http://api.local/v2") == 0 && mock.wifi.body[0] == '\0');
  CHECK(strcmp(mock.wifi.content_type, "application/json") == 0);
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  panio_rt_t *rt = panio_app_rt0();
  check_join(rt);
  check_requests(rt);
  check_overflow_and_loss(rt);
  check_busy(rt);
  return 0;
}
