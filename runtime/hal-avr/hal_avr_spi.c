#include "avr_internal.h"

#include <avr/interrupt.h>

static struct {
  const uint8_t *tx;
  uint8_t *rx;
  panio_err_t *out_err;
  size_t left;
  uint8_t cs;
  volatile uint8_t owner;
} spi;

static void spi_next(uint8_t received);

#if defined(__AVR_ATmega4809__)
static bool spi_ready(void) { return SPI0.CTRLA & SPI_ENABLE_bm; }

static bool spi_enable(uint32_t freq_hz, uint8_t mode) {
  /* shift 1..7 = F_CPU / 2..128 */
  uint8_t shift = 1;
  while (shift < 8 && (F_CPU >> shift) > freq_hz) shift++;
  if (shift == 8) return false;
  /* CLK2X halves the prescalers 4, 16, 64 and 128. */
  uint8_t rate = shift == 7 ? 3 : (uint8_t)((shift - 1) >> 1);
  uint8_t doubled = shift < 7 && (shift & 1) ? SPI_CLK2X_bm : 0;
  SPI0.CTRLB = SPI_SSD_bm | mode;
  SPI0.INTCTRL = SPI_IE_bm;
  SPI0.CTRLA = SPI_MASTER_bm | doubled | (uint8_t)(rate << 1) | SPI_ENABLE_bm;
  return true;
}

static void spi_send(uint8_t byte) { SPI0.DATA = byte; }

ISR(SPI0_INT_vect) {
  SPI0.INTFLAGS = SPI_IF_bm;
  spi_next(SPI0.DATA);
}
#else
static bool spi_ready(void) { return SPCR & _BV(SPE); }

static bool spi_enable(uint32_t freq_hz, uint8_t mode) {
  /* shift 1..7 = F_CPU / 2..128 */
  uint8_t shift = 1;
  while (shift < 8 && (F_CPU >> shift) > freq_hz) shift++;
  if (shift == 8) return false;
  /* SPI2X halves the SPR dividers 4, 16, 64 and 128. */
  uint8_t rate = shift == 7 ? 3 : (uint8_t)((shift - 1) >> 1);
  SPSR = shift < 7 && (shift & 1) ? _BV(SPI2X) : 0;
  SPCR = _BV(SPIE) | _BV(SPE) | _BV(MSTR) | (uint8_t)(mode << CPHA) | rate;
  return true;
}

static void spi_send(uint8_t byte) { SPDR = byte; }

ISR(SPI_STC_vect) { spi_next(SPDR); }
#endif

/* The clock is the fastest supported one that does not exceed freq_hz. */
panio_err_t panio_hal_spi_configure(uint8_t bus, uint8_t mosi, uint8_t miso, uint8_t sck,
                                    uint8_t cs, uint32_t freq_hz, uint8_t mode) {
  bool pins_ok = mosi == PIN_MOSI && sck == PIN_SCK && (miso == PIN_MISO || miso == PANIO_PIN_NONE);
  if (bus != 0 || !pins_ok || mode > 3) return PANIO_ERR_INVALID;
  if (spi.owner != 0) return PANIO_ERR_BUSY;
  /* Classic AVR drops out of master mode when SS is an input and reads low. */
  uint8_t outputs[] = {PIN_SS, cs, mosi, sck};
  for (uint8_t i = 0; i < sizeof outputs; i++) {
    panio_avr_output(outputs[i], i < 2);
  }
  if (!spi_enable(freq_hz, mode)) return PANIO_ERR_INVALID;
  if (miso == PIN_MISO) panio_hal_gpio_configure(miso, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_NONE);
  spi.cs = cs;
  return PANIO_OK;
}

panio_err_t panio_hal_spi_transfer_async(uint8_t bus, const uint8_t *tx, uint8_t *rx, size_t len,
                                         uint8_t task_id, panio_err_t *out_err) {
  if (bus != 0 || !spi_ready() || len == 0) return PANIO_ERR_INVALID;
  if (spi.owner != 0) return PANIO_ERR_BUSY;
  spi.tx = tx + 1;
  spi.rx = rx;
  spi.left = len;
  spi.out_err = out_err;
  spi.owner = (uint8_t)(task_id + 1);
  panio_hal_gpio_write(spi.cs, false);
  spi_send(*tx);
  return PANIO_OK;
}

panio_err_t panio_hal_spi_write_async(uint8_t bus, const uint8_t *tx, size_t len, uint8_t task_id,
                                      panio_err_t *out_err) {
  return panio_hal_spi_transfer_async(bus, tx, NULL, len, task_id, out_err);
}

static void spi_next(uint8_t received) {
  if (spi.rx != NULL) *spi.rx++ = received;
  if (--spi.left > 0) {
    spi_send(*spi.tx++);
    return;
  }
  panio_hal_gpio_write(spi.cs, true);
  panio_avr_complete(&spi.owner, spi.out_err, PANIO_OK);
}
