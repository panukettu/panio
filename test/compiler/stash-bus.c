/* Prints what a program logs whose devices compete for spi0, in stash-devices.test.ts. */
#include "stash.h"

enum { LCD_CS = 17, LCD_DC = 21, PIXEL_BYTES = 8 * 4 * 2, PIXEL_MS = 2, RUN_MS = 400 };

static struct {
  bool busy;
  const uint8_t *tx;
  uint8_t sent[PIXEL_BYTES];
  size_t len;
  uint32_t due_ms;
  uint8_t task;
  panio_err_t *out_err;
} bus;
static uint8_t selected, command = 0x2C;

panio_err_t spy_spi_configure(uint8_t id, uint8_t mosi, uint8_t miso, uint8_t sck, uint8_t cs,
                              uint32_t freq_hz, uint8_t mode) {
  if (bus.busy) return PANIO_ERR_BUSY;
  selected = cs;
  return panio_hal_spi_configure(id, mosi, miso, sck, cs, freq_hz, mode);
}

void spy_gpio_write(uint8_t pin, bool level) {
  CHECK(pin != LCD_DC || !bus.busy || level == mock.levels[LCD_DC]);
  panio_hal_gpio_write(pin, level);
}

/* A frame is the columns, the rows and the pixels, each a command and then its data. */
static void check_display(const uint8_t *tx, size_t len) {
  if (mock.levels[LCD_DC]) {
    CHECK(len == (command == 0x2C ? PIXEL_BYTES : 4));
    return;
  }
  uint8_t next = command == 0x2C ? 0x2A : command + 1;
  CHECK(len == 1 && tx[0] == next);
  command = next;
}

panio_err_t spy_spi_write_async(uint8_t id, const uint8_t *tx, size_t len, uint8_t task_id,
                                panio_err_t *out_err) {
  (void)id;
  if (bus.busy) return PANIO_ERR_BUSY;
  if (selected == LCD_CS) check_display(tx, len);
  bus.busy = true;
  bus.tx = tx;
  bus.len = len;
  bus.due_ms = mock.now_ms + (len == PIXEL_BYTES ? PIXEL_MS : 0);
  bus.task = task_id;
  bus.out_err = out_err;
  memcpy(bus.sent, tx, len);
  return PANIO_OK;
}

static void finish_transfer(void) {
  CHECK(!memcmp(bus.tx, bus.sent, bus.len));
  bus.busy = false;
  *bus.out_err = PANIO_OK;
  CHECK(panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = bus.task}));
}

/* Transfers end between two ticks of the clock, after the tasks that woke up on the first one. */
int main(void) {
  mock_reset(0);
  panio_app_init();
  while (mock.now_ms < RUN_MS) {
    mock_run_for(panio_app_rt0(), 1);
    while (bus.busy && mock.now_ms >= bus.due_ms) {
      finish_transfer();
      mock_run_for(panio_app_rt0(), 0);
    }
  }
  printf("%.*s", mock.log.len, (const char *)mock.log.bytes);
  return 0;
}
