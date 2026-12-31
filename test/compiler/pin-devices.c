/* Exercises Out, In (LOW/HIGH/NONE pulls, active()), when/until on active(), Analog and Pulse. */
#include "stash.h"

enum {
  OUT_LO = 2,
  OUT_HI = 3,
  OUT_DEF = 4,
  IN_LO = 5,
  IN_HI = 6,
  IN_NONE = 7,
};

static panio_gpio_pull_t pulls[MOCK_PINS];
static panio_gpio_mode_t modes[MOCK_PINS];
static panio_gpio_edge_t watched_edges[MOCK_PINS];
static bool watched_seen[MOCK_PINS];

void spy_gpio_configure(uint8_t pin, panio_gpio_mode_t mode, panio_gpio_pull_t pull) {
  modes[pin] = mode;
  pulls[pin] = pull;
  panio_hal_gpio_configure(pin, mode, pull);
}

void spy_gpio_watch_edge(uint8_t pin, panio_gpio_edge_t edge) {
  watched_edges[pin] = edge;
  watched_seen[pin] = true;
  panio_hal_gpio_watch_edge(pin, edge);
}

int main(void) {
  mock_reset(0);
  panio_app_init();

  CHECK(modes[OUT_LO] == PANIO_GPIO_OUTPUT && !mock.levels[OUT_LO]);
  CHECK(modes[OUT_HI] == PANIO_GPIO_OUTPUT && mock.levels[OUT_HI]);
  CHECK(modes[OUT_DEF] == PANIO_GPIO_OUTPUT && !mock.levels[OUT_DEF]);
  CHECK(modes[IN_LO] == PANIO_GPIO_INPUT && pulls[IN_LO] == PANIO_GPIO_PULL_DOWN);
  CHECK(modes[IN_HI] == PANIO_GPIO_INPUT && pulls[IN_HI] == PANIO_GPIO_PULL_UP);
  CHECK(modes[IN_NONE] == PANIO_GPIO_INPUT && pulls[IN_NONE] == PANIO_GPIO_PULL_NONE);
  CHECK(watched_seen[IN_LO] && watched_edges[IN_LO] == PANIO_GPIO_EDGE_BOTH);
  CHECK(watched_seen[IN_HI] && watched_edges[IN_HI] == PANIO_GPIO_EDGE_BOTH);

  mock.adc[27] = 32768;
  run_until(25);
  CHECK_LOG("init false true false;in false false true false false false;"
            "widen true false false true false;out true false true;adc 32768;");
  CHECK(mock.levels[OUT_LO] && !mock.levels[OUT_HI] && mock.levels[OUT_DEF]);

  /* Drive IN_LO HIGH -> active() becomes true -> fires when + wakes until. */
  mock_gpio_edge(IN_LO, true);
  run_until(30);
  CHECK_LOG("when-lo;until-lo;");

  /* Drive IN_HI LOW -> active() becomes true -> fires when + wakes until. */
  mock_gpio_edge(IN_HI, false);
  run_until(35);
  CHECK_LOG("when-hi;until-hi;");

  /* Drive IN_NONE HIGH -> active() becomes true. */
  mock_gpio_edge(IN_NONE, true);
  run_until(40);
  CHECK_LOG("none true true;");

  /* Pulse TX with tickHz: 20, carrierHz: 25, idleLevel: HIGH. */
  run_until(50);
  CHECK(mock.pulse.pin == 0 && mock.pulse.tick_hz == 20 && mock.pulse.carrier_hz == 25);
  CHECK(mock.pulse.idle_level == true && mock.pulse.tx_count == 2);

  /* Pulse RX with explicit idle level HIGH. */
  run_until(70);
  CHECK(mock.pulse.pin == 0 && mock.pulse.idle_level == true && mock.pulse.timeout_ms == 2);
  return 0;
}
