/* Analog input, two UARTs, PWM outputs, an encoder and a distance sensor on a pico. */
#include "harness.h"

enum { SERVO = 2, MOTOR = 6, IN1 = 7, IN2 = 10, BUZZER = 12, KNOB_A = 14, KNOB_B = 15, ECHO = 17 };

static void run_until(uint32_t at_ms) { mock_run_for(panio_app_rt0(), at_ms - mock.now_ms); }

static void receive(const char *text) {
  mock.uart_rx.len = (uint16_t)strlen(text);
  memcpy(mock.uart_rx.bytes, text, mock.uart_rx.len);
}

static void check_analog(void) {
  mock.adc[26] = 65535;
  run_until(10);
  CHECK_LOG("65535 1.0;");
}

/* The same bytes arrive on both ports, and only fit the line of the larger one. */
static void check_ports(void) {
  receive("hello pico\r\n");
  run_until(30);
  CHECK_LOG("small buffer_overflow;large hello pico 10;cut buffer_overflow;");
  static const char sent[] = "\ahi42>hello pico";
  CHECK(mock.uart_tx.len == strlen(sent) && memcmp(mock.uart_tx.bytes, sent, strlen(sent)) == 0);
  receive("\n");
  run_until(60);
  CHECK_LOG("small [];");
}

static void check_outputs(void) {
  run_until(110);
  CHECK(mock.duty[SERVO] == 4915 && mock.duty[BUZZER] == 16384);
  CHECK(!mock.levels[IN1] && mock.levels[IN2] && mock.duty[MOTOR] == 32768);
  run_until(130);
  CHECK_LOG("beeped;");
  CHECK(mock.duty[SERVO] == 3277 && mock.duty[BUZZER] == 0);
  CHECK(mock.levels[IN1] && mock.levels[IN2] && mock.duty[MOTOR] == 65535);
  run_until(150);
  CHECK(mock.duty[SERVO] == 0);
  CHECK(!mock.levels[IN1] && !mock.levels[IN2] && mock.duty[MOTOR] == 0);
}

/* One detent: both pins fall and rise again, `first` before `second`. */
static void turn(uint8_t first, uint8_t second) {
  const uint8_t pins[] = {first, second, first, second};
  for (uint8_t i = 0; i < 4; i++) {
    mock_gpio_edge(pins[i], i >= 2);
    run_until(mock.now_ms);
  }
}

static void check_knob(void) {
  turn(KNOB_A, KNOB_B);
  CHECK_LOG("turn 1 at 1;");
  turn(KNOB_B, KNOB_A);
  CHECK_LOG("turn -1 at 0;");
  run_until(155);
  CHECK_LOG("later 1;");
  run_until(160);
  CHECK_LOG("later -1;");
}

static void check_sonar(void) {
  run_until(235);
  CHECK_LOG("sonar timeout;");
  run_until(252);
  mock_gpio_edge(ECHO, true);
  run_until(254);
  mock_gpio_edge(ECHO, false);
  run_until(255);
  CHECK_LOG("sonar 34.5;");
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  check_analog();
  check_ports();
  check_outputs();
  check_knob();
  check_sonar();
  return 0;
}
