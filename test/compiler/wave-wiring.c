/* Runs a program of wave-drivers-wiring.test.ts. Prints the cs pin or the I2C address and the bytes
 * of each transfer, and in the last line what the program logged. The test defines:
 * REGS       the registers of the I2C chips, or their memory with ADDRESS_BYTES of 2
 * MISO       the bytes of each SPI answer
 * FIFO       the packets that an FUSB302 received
 * I2C_ERROR  why no I2C transfer can start
 * FREES_ALL  for a program that has nothing on its heap in the end */
#include "panio_heap.h"
#include "stash.h"

#ifndef ADDRESS_BYTES
#define ADDRESS_BYTES 1
#endif
#ifndef REGS
#define REGS 0
#endif
#ifndef MISO
#define MISO 0
#endif

enum { RUN_MS = 3000 };

typedef struct {
  const uint8_t *tx;
  uint8_t *rx, sent[256];
  size_t tx_len, rx_len;
  uint8_t chip, task;
  bool busy;
  panio_err_t *out_err;
} transfer_t;

static transfer_t spi, i2c;
static uint8_t selected;
static uint8_t memory[4096] = {REGS};
static const uint8_t miso[] = {MISO};

panio_err_t spy_spi_configure(uint8_t bus, uint8_t mosi, uint8_t miso_pin, uint8_t sck, uint8_t cs,
                              uint32_t freq_hz, uint8_t mode) {
  if (spi.busy) return PANIO_ERR_BUSY;
  selected = cs;
  return panio_hal_spi_configure(bus, mosi, miso_pin, sck, cs, freq_hz, mode);
}

static panio_err_t begin(transfer_t *bus, transfer_t next) {
  if (bus->busy) return PANIO_ERR_BUSY;
  CHECK(next.tx_len <= sizeof bus->sent);
  *bus = next;
  bus->busy = true;
  if (next.tx_len > 0) memcpy(bus->sent, next.tx, next.tx_len);
  return PANIO_OK;
}

panio_err_t spy_spi_transfer_async(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                   uint8_t task_id, panio_err_t *out_err) {
  CHECK(bus == 0);
  return begin(&spi, (transfer_t){.tx = tx, .rx = rx, .tx_len = len, .rx_len = rx ? len : 0,
                                  .chip = selected, .task = task_id, .out_err = out_err});
}

panio_err_t spy_spi_write_async(uint8_t bus, const uint8_t *tx, size_t len, uint8_t task_id,
                                panio_err_t *out_err) {
  return spy_spi_transfer_async(bus, tx, NULL, len, task_id, out_err);
}

panio_err_t spy_i2c_write_read_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t tx_len,
                                     uint8_t *rx, uint16_t rx_len, uint8_t task_id,
                                     panio_err_t *out_err) {
  CHECK(bus == 0);
#ifdef I2C_ERROR
  return I2C_ERROR;
#endif
  return begin(&i2c, (transfer_t){.tx = tx, .rx = rx, .tx_len = tx_len, .rx_len = rx_len,
                                  .chip = addr, .task = task_id, .out_err = out_err});
}

panio_err_t spy_i2c_write_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t tx_len,
                                uint8_t task_id, panio_err_t *out_err) {
  return spy_i2c_write_read_async(bus, addr, tx, tx_len, NULL, 0, task_id, out_err);
}

#ifdef FIFO
enum { STATUS0 = 0x40, STATUS1 = 0x41, PACKETS = 0x43, RX_EMPTY = 0x20 };

/* The packets come one after the other, and the cable has its power line on CC2. */
static void read_registers(uint16_t at, uint8_t *rx, size_t len) {
  static const uint8_t fifo[] = {FIFO};
  static size_t taken;
  if (at == PACKETS) {
    CHECK(taken + len <= sizeof fifo);
    memcpy(rx, &fifo[taken], len);
    taken += len;
    return;
  }
  memory[STATUS0] = 0x10 | ((memory[2] & 4) ? 1 : 3);
  memory[STATUS1] = taken == sizeof fifo ? RX_EMPTY : 0;
  memcpy(rx, &memory[at], len);
}
#else
static void read_registers(uint16_t at, uint8_t *rx, size_t len) { memcpy(rx, &memory[at], len); }
#endif

static void answer_i2c(void) {
  CHECK(i2c.tx_len >= ADDRESS_BYTES);
  uint16_t at = ADDRESS_BYTES == 1 ? i2c.sent[0] : (uint16_t)(i2c.sent[0] << 8 | i2c.sent[1]);
  size_t written = i2c.tx_len - ADDRESS_BYTES;
  CHECK(at + written <= sizeof memory && at + i2c.rx_len <= sizeof memory);
  if (written > 0) memcpy(&memory[at], &i2c.sent[ADDRESS_BYTES], written);
  if (i2c.rx_len > 0) read_registers(at, i2c.rx, i2c.rx_len);
}

static void answer_spi(void) {
  for (size_t i = 0; i < spi.rx_len; i++) spi.rx[i] = miso[i % sizeof miso];
}

static void print_transfer(const transfer_t *bus) {
  printf("%u ", bus->chip);
  for (size_t i = 0; i < bus->tx_len; i++) printf("%02x", bus->sent[i]);
  printf("\n");
}

/* The bytes to send have to stay as they are until the transfer ends. */
static void finish(transfer_t *bus, void (*answer)(void)) {
  if (!bus->busy) return;
  CHECK(!memcmp(bus->tx, bus->sent, bus->tx_len));
  print_transfer(bus);
  answer();
  bus->busy = false;
  *bus->out_err = PANIO_OK;
  CHECK(panio_rt_isr_push((panio_isr_event_t){.type = PANIO_EVENT_TASK_WAKE, .id = bus->task}));
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  while (mock.now_ms < RUN_MS) {
    mock_run_for(panio_app_rt0(), 1);
    finish(&spi, answer_spi);
    finish(&i2c, answer_i2c);
  }
#ifdef FREES_ALL
  CHECK(panio_heap_peak() > 0 && panio_heap_used() == 0);
#endif
  printf("%.*s", mock.log.len, (const char *)mock.log.bytes);
  return 0;
}
