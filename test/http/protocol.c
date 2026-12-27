#include "mock_hal.h"
#include "panio_http.h"
#include "panio_json.h"
#include "panio_ws.h"

#include <assert.h>
#include <float.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

static panio_rt_t rt;
static uint8_t rx[512];
static panio_http_req_t req;

static void check_slice(panio_http_slice_t s, const char *text) {
  assert(s.len == strlen(text) && memcmp(s.ptr, text, s.len) == 0);
}

static uint16_t parse(const char *text) {
  panio_http_req_init(&req, rx, sizeof rx);
  uint16_t status = panio_http_req_poll(&req, 0, 10, 0);
  while (*text && !status) {
    mock_tcp_feed(0, text++, 1);
    mock_run_for(&rt, 1);
    status = panio_http_req_poll(&req, 0, 10, 0);
  }
  return status;
}

static void requests(void) {
  assert(parse("PATCH /x?a+b=%41+%2B&bad=%0 HTTP/1.1\r\nHost: test\r\nCoNnECTION: keep-alive, "
               "Upgrade\r\nX-A:\t value \t\r\ncontent-length: 4\r\n\r\nbody") == 200);
  assert(req.method == PANIO_HTTP_SERVER_PATCH && req.connection_upgrade && !req.connection_close);
  check_slice(req.url, "/x?a+b=%41+%2B&bad=%0");
  check_slice(req.path, "/x");
  check_slice(req.query, "a+b=%41+%2B&bad=%0");
  check_slice(req.body, "body");
  panio_http_slice_t header;
  assert(panio_http_req_header(&req, "x-A", &header.ptr, &header.len));
  check_slice(header, "value");
  assert(!panio_http_req_header(&req, "X", &header.ptr, &header.len));
  char out[4];
  uint16_t len;
  assert(panio_http_req_query(&req, "a b", out, sizeof out, &len));
  assert(len == 3 && !strcmp(out, "A +"));
  assert(!panio_http_req_query(&req, "a b", out, 3, &len));
  assert(!panio_http_req_query(&req, "bad", out, sizeof out, &len));
  assert(!panio_http_req_query(&req, "no", out, sizeof out, &len));
  assert(parse("OPTIONS * HTTP/1.1\r\nHost: a\r\nConnection: CLOSE\r\n\r\n") == 200);
  assert(req.connection_close && req.method == PANIO_HTTP_SERVER_OPTIONS);
}

static void request_errors(void) {
  assert(parse("GET  / HTTP/1.1\r\n\r\n") == 400);
  assert(parse("GET / HTTP/1.0\r\n\r\n") == 400);
  assert(parse("GET / HTTP/1.1\n\n") == 400);
  assert(parse("GET / HTTP/1.1\r\nHost: x\r\nBad : value\r\n\r\n") == 400);
  assert(parse("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: +2\r\n\r\n") == 400);
  assert(parse("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\nContent-Length: 0\r\n\r\n") ==
         400);
  assert(parse("PUT / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n") == 501);
  assert(parse("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 490\r\n\r\n") == 413);
  assert(parse("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 42949672960\r\n\r\n") == 413);
  panio_http_req_init(&req, rx, 16);
  memcpy(rx, "GET / HTTP/1.1\r\n", 16);
  assert(panio_http_req_feed(&req, 16) == 431);
}

static bool route(const char *url) {
  const char *segments[] = {"api", NULL, NULL};
  panio_http_slice_t params[2];
  char scratch[8];
  panio_http_slice_t target = {url, (uint16_t)strlen(url)};
  if (!panio_http_match_route(target, segments, 3, params, 2, scratch, sizeof scratch))
    return false;
  check_slice(params[0], "a/b");
  check_slice(params[1], "J+rg");
  return true;
}

static void routes(void) {
  assert(route("/%61pi/a%2Fb/J+rg?ignored=/"));
  assert(route("/api/a%2fb/J+rg#x"));
  assert(!route("/api/a%2fb/J+rg/"));
  assert(!route("/api//J+rg"));
  assert(!route("/api/a%2fb/%E0"));
  assert(!route("/api/a%2fb/%C0%80"));
  assert(!route("/api/%41/%ED%A0%80"));
  assert(!route("/api/A/%xy"));
  assert(!route("/api/a/b/J+rg"));
  assert(panio_http_match_route((panio_http_slice_t){"/?x", 3}, NULL, 0, NULL, 0, NULL, 0));
}

static void routes_without_leading_slash(void) {
  const char *capture[] = {NULL};
  const char *literal[] = {"api"};
  panio_http_slice_t id;
  char scratch[1];
  assert(!panio_http_match_route((panio_http_slice_t){"*", 1}, capture, 1, &id, 1, scratch,
                                 sizeof scratch));
  assert(!panio_http_match_route((panio_http_slice_t){"", 0}, NULL, 0, NULL, 0, NULL, 0));
  assert(!panio_http_match_route((panio_http_slice_t){"?a=1", 4}, NULL, 0, NULL, 0, NULL, 0));
  assert(!panio_http_match_route((panio_http_slice_t){"api", 3}, literal, 1, NULL, 0, NULL, 0));
}

static void responses(void) {
  char buf[256];
  size_t n = panio_http_write_status(buf, sizeof buf, 200, "text/plain", "X-Foo: y\r\n", 300000,
                                     false, true, "\"abc\"");
  assert(n && n == strlen(buf));
  assert(strstr(buf, "HTTP/1.1 200 OK\r\n") && strstr(buf, "Content-Encoding: gzip\r\n"));
  assert(strstr(buf, "Content-Length: 300000\r\n") && strstr(buf, "Connection: close\r\n"));
  assert(strstr(buf, "ETag: \"abc\"\r\n") && strstr(buf, "Cache-Control: "));
  assert(strstr(buf, "X-Foo: y\r\n") && !strcmp(buf + n - 4, "\r\n\r\n"));
  assert(!panio_http_write_status(buf, 5, 404, "x", NULL, 0, false, false, NULL));
  assert(panio_http_chunk_write(buf, 14, "0123456789", 10) == 0);
  assert(panio_http_chunk_write(buf, 15, "0123456789", 10) == 15);
  assert(!memcmp(buf, "a\r\n0123456789\r\n", 15));
  assert(panio_http_chunk_end(buf, 5) == 5 && !memcmp(buf, "0\r\n\r\n", 5));
  const char *expected = "data: a\ndata: b\ndata: c\ndata: \n\n";
  assert(panio_http_sse_write(buf, sizeof buf, NULL, NULL, NULL, "a\rb\r\nc\n") ==
         strlen(expected));
  assert(!strcmp(buf, expected));
  assert(!panio_http_sse_write(buf, sizeof buf, "x\ninvalid", NULL, NULL, ""));
  assert(!panio_http_sse_write(buf, 8, NULL, NULL, NULL, ""));
}

static void write_json(void) {
  char buf[192];
  panio_json_writer_t w;
  panio_json_writer_init(&w, buf, sizeof buf);
  panio_json_write_object_begin(&w);
  panio_json_write_key(&w, "nested");
  panio_json_write_array_begin(&w);
  panio_json_write_i32(&w, INT32_MIN);
  panio_json_write_u32(&w, UINT32_MAX);
  panio_json_write_i64(&w, INT64_MIN);
  panio_json_write_f32(&w, 1.2345678f);
  panio_json_write_f32(&w, NAN);
  panio_json_write_f32(&w, INFINITY);
  panio_json_write_bool(&w, true);
  panio_json_write_object_begin(&w);
  panio_json_write_object_end(&w);
  panio_json_write_array_end(&w);
  panio_json_write_key(&w, "s");
  panio_json_write_string(&w, "\"\\\b\f\n\r\t\x01");
  panio_json_write_object_end(&w);
  assert(!w.overflow && w.len == strlen(buf));
  assert(!strcmp(buf, "{\"nested\":[-2147483648,4294967295,-9223372036854775808,1.23457,"
                      "null,null,true,{}],\"s\":\"\\\"\\\\\\b\\f\\n\\r\\t\\u0001\"}"));
  char small[] = "xxxxx";
  panio_json_writer_init(&w, small, 4);
  panio_json_write_null(&w);
  assert(w.overflow && w.len <= 3 && small[w.len] == '\0' && small[4] == 'x');
}

static panio_json_scanner_t scan(const char *text) {
  return (panio_json_scanner_t){.src = text, .len = (uint16_t)strlen(text)};
}

static void scan_json(void) {
  panio_json_scanner_t s =
      scan(" {\"\\u0061\": [{\"b\": [false,null,1e99]}],"
           "\"b\":[\"\\u00fc\\ud83c\\udf0d\\\"\\\\\\/\\b\\f\\n\\r\\t\",-2147483648,"
           "4294967295,-9223372036854775808,12.5e-1,true,null]} \n");
  char buf[32];
  int32_t i;
  uint32_t u;
  int64_t big;
  float f;
  bool b;
  assert(panio_json_object_begin(&s) && panio_json_object_next(&s));
  assert(panio_json_key(&s, buf, sizeof buf) && !strcmp(buf, "a"));
  assert(panio_json_skip_value(&s) && panio_json_object_next(&s));
  assert(panio_json_key(&s, buf, sizeof buf) && !strcmp(buf, "b"));
  assert(panio_json_array_begin(&s) && panio_json_array_next(&s));
  assert(panio_json_string(&s, buf, sizeof buf) && !strcmp(buf, "ü🌍\"\\/\b\f\n\r\t"));
  assert(panio_json_array_next(&s) && panio_json_i32(&s, &i) && i == INT32_MIN);
  assert(panio_json_array_next(&s) && panio_json_u32(&s, &u) && u == UINT32_MAX);
  assert(panio_json_array_next(&s) && panio_json_i64(&s, &big) && big == INT64_MIN);
  assert(panio_json_array_next(&s) && panio_json_f32(&s, &f) && f == 1.25f);
  assert(panio_json_array_next(&s) && panio_json_bool(&s, &b) && b);
  assert(panio_json_array_next(&s) && panio_json_null(&s));
  assert(!panio_json_array_next(&s) && panio_json_array_end(&s));
  assert(!panio_json_object_next(&s) && panio_json_object_end(&s));
  assert(panio_json_finish(&s, true) == PANIO_JSON_OK);
}

static void truncated_key(const char *text, uint16_t cap, const char *expected) {
  panio_json_scanner_t s = scan(text);
  char key[4];
  bool truncated = false;
  assert(panio_json_key_fit(&s, key, cap, &truncated));
  assert(truncated && s.string_len == strlen(expected) && !strcmp(key, expected));
}

static void json_key_fit(void) {
  panio_json_scanner_t s = scan("{\"i\\u0064-ü\\ud83c\\udf0d\" : [{\"x\":0}],\"i\\u0064\":7}");
  char key[3];
  bool truncated = false;
  uint32_t value;
  assert(panio_json_object_begin(&s) && panio_json_object_next(&s));
  assert(panio_json_key_fit(&s, key, sizeof key, &truncated));
  assert(truncated && !strcmp(key, "id"));
  assert(panio_json_skip_value(&s) && panio_json_object_next(&s));
  assert(panio_json_key_fit(&s, key, sizeof key, &truncated));
  assert(!truncated && !strcmp(key, "id"));
  assert(panio_json_u32(&s, &value) && value == 7);
  assert(panio_json_object_end(&s) && panio_json_finish(&s, true) == PANIO_JSON_OK);

  s = scan("\"skip\":7");
  assert(panio_json_key_fit(&s, NULL, 16, &truncated));
  assert(truncated && s.string_len == 0 && panio_json_u32(&s, &value) && value == 7);

  truncated_key("\"aü\":", 3, "a");
  truncated_key("\"a\\u00fc\":", 3, "a");
  truncated_key("\"€x\":", 3, "");
  truncated_key("\"€x\":", 4, "€");
  truncated_key("\"\\ud83c\\udf0d\":", 4, "");

  const char *bad[] = {"\"long\\x\":", "\"long\\ud800\":", "\"long\xc0\x80\":", "\"long\" 1"};
  for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
    s = scan(bad[i]);
    assert(!panio_json_key_fit(&s, key, sizeof key, &truncated));
    assert(s.err == PANIO_JSON_INVALID_JSON);
  }
  s = scan("\"long\":");
  assert(!panio_json_key(&s, key, sizeof key) && s.err == PANIO_JSON_BUFFER_OVERFLOW);
}

static void invalid_json(void) {
  const char *bad[] = {"",
                       "[1,]",
                       "[,1]",
                       "{\"x\" 1}",
                       "{0:2}",
                       "01",
                       "-",
                       "1.",
                       "1e+",
                       "truex",
                       "null false",
                       "\v0",
                       "\"\\x\"",
                       "\"\\uDC00\"",
                       "\"\\ud800x\"",
                       "\"\xc0\x80\"",
                       "\"\n\"",
                       "[[[[[[[[[[[[[[[[[0]]]]]]]]]]]]]]]]]"};
  for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
    panio_json_scanner_t s = scan(bad[i]);
    panio_json_skip_value(&s);
    assert(panio_json_finish(&s, true) == PANIO_JSON_INVALID_JSON);
  }
  panio_json_scanner_t s = scan("\"\\u20AC\"");
  char buf[3];
  assert(!panio_json_string(&s, buf, sizeof buf) && s.err == PANIO_JSON_BUFFER_OVERFLOW);
  s = scan("9223372036854775808");
  int64_t n;
  assert(!panio_json_i64(&s, &n) && s.err == PANIO_JSON_TYPE_MISMATCH);
  s = scan("{}");
  assert(panio_json_skip_value(&s) && panio_json_finish(&s, false) == PANIO_JSON_MISSING_FIELD);
}

static void json_numbers(void) {
  panio_json_scanner_t s = scan("3.4028235e+38");
  float f;
  assert(panio_json_f32(&s, &f) && f == FLT_MAX);
  s = scan("-3.4028236e38");
  assert(!panio_json_f32(&s, &f) && s.err == PANIO_JSON_TYPE_MISMATCH);
  s = scan("4294967296");
  uint32_t u;
  assert(!panio_json_u32(&s, &u) && s.err == PANIO_JSON_TYPE_MISMATCH);
  s = scan("1.2");
  int32_t i;
  assert(!panio_json_i32(&s, &i) && s.err == PANIO_JSON_TYPE_MISMATCH);
  char buf[64];
  panio_json_writer_t w;
  panio_json_writer_init(&w, buf, sizeof buf);
  panio_json_write_array_begin(&w);
  panio_json_write_f32(&w, -0.0001f);
  panio_json_write_f32(&w, 999999.875f);
  panio_json_write_f32(&w, 1.234567e-12f);
  panio_json_write_string_n(&w, "a\0b", 3);
  panio_json_write_array_end(&w);
  assert(!strcmp(buf, "[-0.0001,1e+06,1.23457e-12,\"a\\u0000b\"]"));
}

static panio_ws_t ws;

static panio_ws_result_t frame(const uint8_t *bytes, size_t len) {
  panio_ws_result_t result = PANIO_WS_MORE;
  for (size_t i = 0; i < len; i++) {
    size_t consumed;
    assert(result == PANIO_WS_MORE);
    result = panio_ws_feed(&ws, bytes + i, 1, &consumed);
    assert(consumed == 1);
  }
  return result;
}

static void websocket(void) {
  char key[29];
  assert(panio_ws_accept_key("dGhlIHNhbXBsZSBub25jZQ==", 24, key));
  assert(!strcmp(key, "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="));
  assert(!panio_ws_accept_key("bad", 3, key));
  panio_ws_init(&ws, rx, sizeof rx);
  const uint8_t first[] = {1, 130, 1, 2, 3, 4, 'a' ^ 1, 'b' ^ 2};
  const uint8_t ping[] = {137, 129, 1, 2, 3, 4, '!' ^ 1};
  const uint8_t pong[] = {138, 128, 1, 2, 3, 4};
  const uint8_t last[] = {128, 129, 1, 2, 3, 4, 'c' ^ 1};
  assert(frame(first, sizeof first) == PANIO_WS_MORE);
  assert(frame(ping, sizeof ping) == PANIO_WS_REPLY);
  assert(ws.reply_len == 3 && !memcmp(ws.reply, "\x8a\x01!", 3));
  assert(frame(pong, sizeof pong) == PANIO_WS_MORE);
  assert(frame(last, sizeof last) == PANIO_WS_TEXT);
  assert(ws.len == 3 && !memcmp(ws.data, "abc", 3));
  const uint8_t close[] = {136, 130, 0, 0, 0, 0, 3, 232};
  assert(frame(close, sizeof close) == PANIO_WS_CLOSED);
  assert(ws.reply_len == 4 && !memcmp(ws.reply, "\x88\x02\x03\xe8", 4));
}

static void upgrade(void) {
  char buf[192];
  assert(
      parse("GET /ws HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: WebSocket\r\n"
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 12\r\n\r\n") ==
      200);
  assert(!panio_ws_write_upgrade(buf, sizeof buf, &req));
  assert(
      parse("GET /ws HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: WebSocket\r\n"
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n") ==
      200);
  size_t len = panio_ws_write_upgrade(buf, sizeof buf, &req);
  assert(len && strlen(buf) == len);
  assert(strstr(buf, "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n"));
}

static void websocket_in_place(void) {
  static uint8_t bytes[65536 + 14] = {0x82, 0xff, 0, 0, 0, 0, 0, 1, 0, 0, 1, 2, 3, 4};
  panio_ws_init(&ws, bytes, 65536);
  size_t used;
  assert(panio_ws_feed(&ws, bytes, sizeof bytes, &used) == PANIO_WS_BINARY);
  assert(ws.len == 65536 && used == sizeof bytes && bytes[0] == 1 && bytes[65535] == 4);
  assert(panio_ws_encode(bytes, sizeof bytes, PANIO_WS_BINARY, bytes, ws.len) == 65546);
  assert(!memcmp(bytes, "\x82\x7f\0\0\0\0\0\x01\0\0\x01\x02\x03\x04", 14));
  const uint8_t invalid[] = {129, 129, 0, 0, 0, 0, 0xff};
  assert(frame(invalid, sizeof invalid) == PANIO_WS_CLOSED);
  assert(!memcmp(ws.reply, "\x88\x02\x03\xef", 4));
}

static void websocket_lengths(void) {
  uint8_t large[134] = {130, 254, 0, 126, 0, 0, 0, 0};
  panio_ws_init(&ws, rx, sizeof rx);
  assert(frame(large, sizeof large) == PANIO_WS_BINARY && ws.len == 126);
  assert(panio_ws_encode(large, sizeof large, PANIO_WS_BINARY, rx, 126) == 130);
  assert(!memcmp(large, "\x82\x7e\0\x7e", 4));
  const uint8_t unmasked[] = {129, 1};
  assert(frame(unmasked, sizeof unmasked) == PANIO_WS_CLOSED);
  assert(!memcmp(ws.reply, "\x88\x02\x03\xea", 4));
  panio_ws_init(&ws, rx, sizeof rx);
  const uint8_t huge[] = {130, 255, 0, 0, 0, 1, 0, 0, 0, 0};
  assert(frame(huge, sizeof huge) == PANIO_WS_CLOSED);
  assert(!memcmp(ws.reply, "\x88\x02\x03\xf1", 4));
}

static void access_point(void) {
  panio_wifi_err_t err = PANIO_WIFI_BUSY;
  assert(panio_hal_wifi_start_ap_async("lab", "short", 0, 0, &err) == PANIO_ERR_INVALID);
  assert(panio_hal_wifi_start_ap_async("lab", "", 0, 0, &err) == PANIO_OK);
  assert(!panio_hal_wifi_is_ap_active());
  mock_run_for(&rt, 1);
  assert(err == PANIO_WIFI_OK && panio_hal_wifi_is_ap_active());
  assert(mock.wifi.ap_channel == 1 && !strcmp(mock.wifi.ap_ssid, "lab"));
  assert(!strcmp(panio_hal_wifi_ap_ip(), "192.168.4.1"));
  panio_hal_wifi_stop_ap();
  assert(!strcmp(panio_hal_wifi_ap_ip(), "0.0.0.0"));
}

static void mock_tcp(void) {
  panio_tcp_err_t err[2] = {PANIO_TCP_IO_ERROR, PANIO_TCP_IO_ERROR};
  assert(panio_hal_tcp_listen(0, 2) == PANIO_OK && panio_hal_tcp_port() != 0);
  for (uint8_t i = 0; i < 2; i++) {
    assert(panio_hal_tcp_accept_async(i, i, &err[i]) == PANIO_OK);
    mock_tcp_connect(i);
  }
  mock_run_for(&rt, 1);
  assert(err[0] == PANIO_TCP_OK && err[1] == PANIO_TCP_OK);
  panio_http_req_init(&req, rx, sizeof rx);
  assert(!panio_http_req_poll(&req, 0, 5, 0));
  uint8_t byte;
  uint16_t len = 42;
  assert(panio_hal_tcp_recv_async(1, &byte, 1, 2, &len, 1, &err[1]) == PANIO_OK);
  assert(panio_hal_tcp_recv_async(1, &byte, 1, 1, &len, 1, &err[1]) == PANIO_ERR_BUSY);
  mock_run_for(&rt, 2);
  assert(err[1] == PANIO_TCP_TIMEOUT && len == 0);
  mock_run_for(&rt, 3);
  assert(panio_http_req_poll(&req, 0, 5, 0) == 408);
  assert(panio_hal_tcp_recv_async(1, &byte, 1, PANIO_TCP_NO_TIMEOUT, &len, 1, &err[1]) == PANIO_OK);
  mock_tcp_feed(1, "x", 1);
  mock_run_for(&rt, 1);
  assert(err[1] == PANIO_TCP_OK && len == 1 && byte == 'x');
  static const uint8_t asset[1500] = {[1499] = 42};
  panio_http_send_t tx = {.data = asset, .remaining = sizeof asset, .flags = PANIO_TCP_SEND_STATIC};
  assert(!panio_http_send_poll(&tx, 1, 1));
  mock_run_for(&rt, 1);
  assert(mock.tcp[1].tx.len == 1460 &&
         mock.tcp[1].flags == (PANIO_TCP_SEND_STATIC | PANIO_TCP_SEND_MORE));
  assert(!panio_http_send_poll(&tx, 1, 1));
  mock_run_for(&rt, 1);
  assert(panio_http_send_poll(&tx, 1, 1) && tx.err == PANIO_TCP_OK);
  assert(mock.tcp[1].flags == PANIO_TCP_SEND_STATIC && mock.tcp[1].tx.bytes[1499] == 42);
}

int main(void) {
  mock_reset(UINT32_MAX - 3);
  panio_rt_init(&rt);
  access_point();
  mock_tcp();
  requests();
  request_errors();
  upgrade();
  panio_hal_tcp_stop();
  assert(!panio_hal_tcp_is_open(1) && !panio_hal_tcp_port());
  routes();
  routes_without_leading_slash();
  responses();
  write_json();
  scan_json();
  json_key_fit();
  invalid_json();
  json_numbers();
  websocket();
  websocket_in_place();
  websocket_lengths();
  puts("ok");
}
