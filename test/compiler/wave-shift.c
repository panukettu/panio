/* The shift registers of wave-drivers-wiring.test.ts. Prints the bytes that the outputs get, with a
 * space for each latch pulse, and then the log. The inputs hold the bits of 0xB1 and 0x0F. */
#include "stash.h"

enum { OUT_DATA = 10, OUT_CLOCK, OUT_LATCH, IN_DATA, IN_CLOCK, IN_LOAD };

static const uint8_t held[] = {0xB1, 0x0F};
static uint8_t position, bits, shifted;

static void shift_out(void) {
  shifted = (uint8_t)(shifted << 1 | mock.levels[OUT_DATA]);
  bits = (bits + 1) % 8;
  if (bits == 0) printf("%02x", shifted);
}

void spy_gpio_write(uint8_t pin, bool level) {
  bool rises = level && !mock.levels[pin];
  panio_hal_gpio_write(pin, level);
  if (pin == IN_LOAD && !level) position = 0;
  if (!rises) return;
  if (pin == OUT_CLOCK) shift_out();
  if (pin == OUT_LATCH) printf(" ");
  if (pin == IN_CLOCK) position += 1;
}

bool spy_gpio_read(uint8_t pin) {
  CHECK(pin == IN_DATA && position < 8 * sizeof held);
  return held[position / 8] >> (7 - position % 8) & 1;
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  run_until(50);
  printf("\n%.*s", mock.log.len, (const char *)mock.log.bytes);
  return 0;
}
