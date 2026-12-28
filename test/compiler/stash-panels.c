/* A display and a raw device that take turns on spi0, in stash-devices.test.ts. */
#include "stash.h"

enum { LCD_CS = 17, RAW_CS = 20, RAW_BYTE = 0xA5 };

static uint8_t selected;
static uint16_t raw_transfers;

/* A HAL has one set of pins and one mode per bus, those of the last call. */
panio_err_t spy_spi_configure(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck, uint8_t cs,
                              uint32_t freq_hz, uint8_t mode) {
  CHECK(mode == (cs == RAW_CS ? 3 : LCD_MODE) && freq_hz == (cs == RAW_CS ? 1000000 : 40000000));
  CHECK(cs != RAW_CS || miso == 16);
  selected = cs;
  return panio_hal_spi_configure(bus, mosi, miso, sck, cs, freq_hz, mode);
}

panio_err_t spy_spi_write_async(uint8_t bus, const uint8_t *tx, size_t len, uint8_t task_id,
                                panio_err_t *out_err) {
  bool raw = tx[0] == RAW_BYTE;
  CHECK(selected == (raw ? RAW_CS : LCD_CS));
  raw_transfers += raw;
  return panio_hal_spi_write_async(bus, tx, len, task_id, out_err);
}

panio_err_t spy_spi_transfer_async(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                   uint8_t task_id, panio_err_t *out_err) {
  CHECK(tx[0] == RAW_BYTE && selected == RAW_CS);
  raw_transfers += 1;
  return panio_hal_spi_transfer_async(bus, tx, rx, len, task_id, out_err);
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  run_until(900);
  CHECK_LOG("init true;");
  CHECK(raw_transfers > 0);
  mock.spi_tx.len = 0;
  run_until(1100);
  CHECK_LOG("165 7;flush true;");
  uint16_t reds = 0;
  for (uint16_t i = 1; i < mock.spi_tx.len; i++) {
    reds += mock.spi_tx.bytes[i - 1] == 0xF8 && mock.spi_tx.bytes[i] == 0x00;
  }
  CHECK(reds == 8 * 4);
  return 0;
}
