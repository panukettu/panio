/* Changes the address of the radio, whose calls all write it into one buffer like the real ones. */
#include "harness.h"

static const char *address = "10.0.0.1";

static const char *write_address(void) {
  static char text[16];
  return strcpy(text, address);
}

const char *spy_wifi_ip(void) { return write_address(); }
const char *spy_wifi_ap_ip(void) { return write_address(); }

int main(void) {
  mock_reset(0);
  mock.wifi.http_body = address;
  panio_app_init();
  mock_wifi_link(true);
  mock_run_for(panio_app_rt0(), 50);
  CHECK_LOG("");
  address = "10.0.0.2";
  mock.wifi.http_body = address;
  mock_run_for(panio_app_rt0(), 50);
  fwrite(mock.log.bytes, 1, mock.log.len, stdout);
  return 0;
}
