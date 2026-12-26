/* Five I2C chips on the two buses of a pico, one after the other. */
#include "harness.h"

#define REPLY(...)                                  \
  do {                                              \
    const uint8_t bytes[] = {__VA_ARGS__};          \
    memcpy(mock.i2c_reply, bytes, sizeof bytes);    \
  } while (0)

/* Compares every byte written to the buses since the last call. */
#define SENT(...)                                                    \
  do {                                                               \
    const uint8_t bytes[] = {__VA_ARGS__};                           \
    CHECK(mock.i2c_tx.len == sizeof bytes);                          \
    CHECK(memcmp(mock.i2c_tx.bytes, bytes, sizeof bytes) == 0);      \
    mock.i2c_tx.len = 0;                                             \
  } while (0)

static void run_until(uint32_t at_ms) { mock_run_for(panio_app_rt0(), at_ms - mock.now_ms); }

static void check_motion(void) {
  REPLY(0x68);
  run_until(20);
  CHECK_LOG("not_initialized;");
  REPLY(0x10, 0, 0xE0, 0, 8, 0, 0xFE, 0xAC, 2, 0x8F, 0xFA, 0xE2, 0, 0);
  run_until(90);
  CHECK_LOG("1.0 -2.0 0.5 35.53 10.0 -20.0 0.0;");
  CHECK(mock.i2c_addr == 0x68);
  SENT(0x75, 0x6B, 1, 0x1B, 8, 0x1C, 16, 0x3B);
}

static void check_clock(void) {
  REPLY(0x59, 0x43, 0x23, 3, 0x21, 0x92, 0x07);
  run_until(190);
  CHECK_LOG("invalid_time;2107-12-21 23:43:59;");
  SENT(0, 0x56, 0x45, 0x23, 6, 1, 0x81, 0, 0x0F, 0x0F, 0x5B, 0x0F, 0);
}

static void check_meter(void) {
  REPLY(0x0F, 0xA0);
  run_until(290);
  CHECK_LOG("2.0 V 0.04 V 2.0 A 4.0 W;");
  SENT(1, 2);
}

static void check_converter(void) {
  REPLY(0xC0, 0);
  run_until(390);
  CHECK_LOG("-1.024 V;invalid_channel;");
  CHECK(mock.i2c_addr == 0x48);
  SENT(1, 0xE5, 0x83, 1, 0);
}

static void check_outputs(void) {
  run_until(450);
  CHECK_LOG("ready;");
  CHECK(mock.i2c_addr == 0x40);
  SENT(0, 0x30, 0xFE, 121, 0, 0x20, 0, 0xA0, 6, 0, 0, 0, 12, 18, 0, 0, 0xEC, 1);
  mock.i2c_result = PANIO_ERR_NACK;
  run_until(500);
  CHECK_LOG("nack;");
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  check_motion();
  check_clock();
  check_meter();
  check_converter();
  check_outputs();
  return 0;
}
