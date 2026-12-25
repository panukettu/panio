/* The spec v0 example app on a pico. */
#include "harness.h"

enum { LED = 25, BTN = 15, INIT = 27, WINDOW = 7, PAGE = 129, PAGES = 8 };

static const uint8_t *page(int index) { return &mock.i2c_tx.bytes[INIT + WINDOW + index * PAGE]; }

static void check_display(void) {
  CHECK(mock.i2c_addr == 0x3C);
  CHECK(mock.i2c_tx.len == INIT + WINDOW + PAGES * PAGE);
  CHECK(mock.i2c_tx.bytes[1] == 0xAE && mock.i2c_tx.bytes[INIT - 1] == 0xAF);
  int lit[PAGES] = {0};
  for (int p = 0; p < PAGES; p++) {
    CHECK(page(p)[0] == 0x40);
    for (int x = 1; x < PAGE; x++) lit[p] += page(p)[x] != 0;
  }
  /* The text covers rows 28..34, so its pixels sit in pages 3 and 4. */
  for (int p = 0; p < PAGES; p++) CHECK((lit[p] > 0) == (p == 3 || p == 4));
  /* The left stem of the "H" at x = 8. */
  CHECK(page(3)[1 + 8] == 0xF0 && page(4)[1 + 8] == 0x07);
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  panio_rt_t *rt = panio_app_rt0();
  mock_run_for(rt, 400);
  check_display();
  CHECK(!mock.levels[LED]);

  mock_run_for(rt, 200); /* 600 */
  CHECK(mock.levels[LED]);
  mock_run_for(rt, 500); /* 1100 */
  CHECK(!mock.levels[LED]);
  mock_run_for(rt, 500); /* 1600 */
  CHECK(mock.levels[LED]);
  CHECK_LOG("");

  mock_gpio_edge(BTN, false);
  mock_gpio_edge_at(1605, BTN, true); /* contact bounce */
  mock_gpio_edge_at(1610, BTN, false);
  mock_run_for(rt, 100);
  CHECK_LOG("toggled");
  mock_run_for(rt, 2000);
  CHECK(mock.levels[LED]);

  mock_gpio_edge(BTN, true);
  mock_run_for(rt, 100);
  mock_gpio_edge(BTN, false);
  mock_run_for(rt, 600);
  CHECK_LOG("toggled");
  CHECK(!mock.levels[LED]);
  return 0;
}
