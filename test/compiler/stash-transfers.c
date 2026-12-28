/* Raw I2C and SPI transfers of arrays in flash and in RAM, in stash-devices.test.ts. */
#include "stash.h"

static bool from_flash;
static char origins[32];

void spy_read_flash(void *to, const void *from, size_t size) {
  from_flash = true;
  memcpy(to, from, size);
}

panio_err_t spy_i2c_write_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t tx_len,
                                uint8_t task_id, panio_err_t *out_err) {
  strcat(origins, from_flash ? "F" : "R");
  from_flash = false;
  return panio_hal_i2c_write_async(bus, addr, tx, tx_len, task_id, out_err);
}

static void check_writes(void) {
  run_until(20);
  CHECK_LOG("sent;sent;buffer_overflow;");
  CHECK_SENT(mock.i2c_tx, 0xAB, 0xCD, 0x00, 0x10, 0xAB, 0xCD, 1, 2, 3, 1, 2, 3);
  CHECK(strcmp(origins, "FFFRR") == 0);
}

static void check_reads(void) {
  REPLY(9, 8, 7, 6);
  run_until(40);
  CHECK_LOG("9 8 7;watched 9 8 7 6;9 6;");
  CHECK_SENT(mock.i2c_tx, 0x05);
  mock.i2c_result = PANIO_ERR_NACK;
  run_until(60);
  CHECK_LOG("nack 9;");
  mock.i2c_result = PANIO_OK;
}

static void check_registers(void) {
  run_until(80);
  CHECK_LOG("reg 9;");
  CHECK_SENT(mock.i2c_tx, 0x0F, 0x0F, 77);
}

/* A bus echoes what it gets, so an array that is too short ends the transfer. */
static void check_spi(void) {
  run_until(100);
  CHECK_LOG("swap 1 2 3 0;swap 171 205;");
  CHECK_SENT(mock.spi_tx, 0xAB, 0xCD, 1, 2, 3, 0xAB, 0xCD);
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  check_writes();
  check_reads();
  check_registers();
  check_spi();
  return 0;
}
