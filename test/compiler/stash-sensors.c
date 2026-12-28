/* The sensors, the relay, the fan and the small display of stash-devices.test.ts on a pico. */
#include "stash.h"

enum { FAN_1 = 10, FAN_2 = 11, RELAY = 12, DOOR = 13, DOUT = 14 };

/* Pulses of the HX711 are timed, so the clock has to advance while the app looks at it. */
uint32_t spy_now_us(void) {
  static uint32_t looks;
  return mock.now_ms * 1000 + looks++;
}

static void check_power(void) {
  REPLY(0x0B, 0xB8);
  run_until(20);
  CHECK_LOG("battery 3.750 0.0075 0.075 0.281;");
  CHECK(mock.i2c_addr == 0x40);
  run_until(50);
  CHECK_LOG("rail 3.000 0.0150 0.300 0.900;");
  CHECK(mock.i2c_addr == 0x41);
}

static void check_angles(void) {
  REPLY(0x80, 0x00);
  run_until(70);
  CHECK_LOG("knob 8192 180.0;");
  CHECK(mock.i2c_addr == 0x06);
  REPLY(0x20, 0x08, 0x00);
  run_until(90);
  CHECK_LOG("wheel 2048 180.0 true false false;");
  CHECK(mock.i2c_addr == 0x36);
}

static void check_radar(void) {
  static const uint8_t frame[] = {0xF4, 0xF3, 0xF2, 0xF1, 13,   0,    2, 0xAA, 3,    0x2C, 0x01, 80,
                                  0x90, 0x01, 45,   0x2D, 0x01, 0x55, 0, 0xF8, 0xF7, 0xF6, 0xF5};
  memcpy(mock.uart_rx.bytes, frame, sizeof frame);
  mock.uart_rx.len = sizeof frame;
  run_until(110);
  CHECK_LOG("radar 3 300 80 400 45 301;");
}

static void check_fan(void) {
  run_until(125);
  CHECK(mock.duty[FAN_1] == 32768 && mock.duty[FAN_2] == 0);
  run_until(135);
  CHECK(mock.duty[FAN_1] == 0 && mock.duty[FAN_2] == 65535);
  run_until(145);
  CHECK(mock.duty[FAN_1] == 65535 && mock.duty[FAN_2] == 65535);
  run_until(155);
  CHECK(mock.duty[FAN_1] == 0 && mock.duty[FAN_2] == 0);
}

static void check_oled(void) {
  mock.i2c_tx.len = 0;
  run_until(180);
  CHECK_LOG("oled true true;");
  CHECK(mock.i2c_addr == 0x3C);
  const uint8_t *init = mock.i2c_tx.bytes;
  CHECK(init[5] == 39 && init[26] == 0xAD && init[27] == 0x30 && init[28] == 0xAF);
  static const uint8_t window[] = {0x00, 0x21, 28, 99, 0x22, 0, 4};
  const uint8_t *flush = init + 29;
  CHECK(!memcmp(flush, window, sizeof window));
  const uint8_t *page = flush + sizeof window;
  CHECK(page[0] == 0x40 && page[1] == 0xFF && page[72] == 0xFF);
  CHECK(mock.i2c_tx.len == 29 + 7 + 5 * 73);
}

static void check_scale(void) {
  mock.levels[DOUT] = false;
  run_until(300);
  CHECK_LOG("scale 0 50.0 0.0 2.0;");
  mock.levels[DOUT] = true;
  run_until(900);
  CHECK_LOG("scale timeout;");
}

static void check_door(void) {
  mock_gpio_edge(DOOR, false);
  run_until(901);
  CHECK_LOG("change false;");
  run_until(910);
  CHECK_LOG("late false;fell false;");
  CHECK(mock.levels[RELAY]);
  mock_gpio_edge(DOOR, true);
  run_until(911);
  CHECK_LOG("change true;rose true false;");
  CHECK(!mock.levels[RELAY]);
  run_until(920);
  CHECK_LOG("late true;");
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  CHECK(mock.levels[RELAY] && mock.levels[DOOR]);
  run_until(5);
  CHECK_LOG("relay true false true true;");
  check_power();
  check_angles();
  check_radar();
  check_fan();
  check_oled();
  check_scale();
  check_door();
  return 0;
}
