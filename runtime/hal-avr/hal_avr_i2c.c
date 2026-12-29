#include "avr_internal.h"

#include <avr/interrupt.h>

#define I2C_TIMEOUT_MS 50 /* without progress on the bus, clock stretching included */

static struct {
  const uint8_t *tx;
  uint8_t *rx;
  panio_err_t *out_err;
  uint16_t tx_left;
  uint16_t rx_left;
  uint8_t addr;
  uint8_t timeout_ms;
  volatile uint8_t owner;
} i2c;

static void i2c_complete(panio_err_t err);

#if defined(__AVR_ATmega4809__)
static bool i2c_ready(void) { return TWI0.MCTRLA & TWI_ENABLE_bm; }

static void i2c_enable(uint32_t freq_hz) {
  /* 5 cycles of synchronisation plus about 300 ns of rise time per period */
  uint32_t half_period = F_CPU / 2 / freq_hz;
  uint32_t baud = half_period > 8 ? half_period - 7 : 1;
  TWI0.MCTRLA = 0;
  TWI0.MBAUD = baud > 255 ? 255 : (uint8_t)baud;
  TWI0.MCTRLA = TWI_WIEN_bm | TWI_RIEN_bm | TWI_ENABLE_bm;
  TWI0.MSTATUS = TWI_BUSSTATE_IDLE_gc;
}

static void i2c_address(void) { TWI0.MADDR = (uint8_t)(i2c.addr << 1) | (i2c.tx_left == 0); }

static bool i2c_begin(void) {
  i2c_address();
  return true;
}

static void i2c_abort(void) {
  uint8_t control = TWI0.MCTRLA;
  TWI0.MCTRLA = 0;
  TWI0.MCTRLA = control;
  TWI0.MSTATUS = TWI_BUSSTATE_IDLE_gc;
}

static void i2c_stop(panio_err_t err) {
  TWI0.MCTRLB = TWI_ACKACT_NACK_gc | TWI_MCMD_STOP_gc;
  i2c_complete(err);
}

static void i2c_byte_received(void) {
  *i2c.rx++ = TWI0.MDATA;
  if (--i2c.rx_left > 0) TWI0.MCTRLB = TWI_ACKACT_ACK_gc | TWI_MCMD_RECVTRANS_gc;
  else i2c_stop(PANIO_OK);
}

static void i2c_byte_sent(void) {
  if (i2c.tx_left > 0) {
    i2c.tx_left--;
    TWI0.MDATA = *i2c.tx++;
  } else if (i2c.rx_left > 0) {
    i2c_address();
  } else {
    i2c_stop(PANIO_OK);
  }
}

ISR(TWI0_TWIM_vect) {
  i2c.timeout_ms = I2C_TIMEOUT_MS;
  uint8_t status = TWI0.MSTATUS;
  if (status & (TWI_ARBLOST_bm | TWI_BUSERR_bm)) {
    TWI0.MSTATUS = TWI_WIF_bm | TWI_RIF_bm | TWI_ARBLOST_bm | TWI_BUSERR_bm;
    i2c_complete(status & TWI_BUSERR_bm ? PANIO_ERR_BUS : PANIO_ERR_ARB);
  } else if (status & TWI_RIF_bm) {
    i2c_byte_received();
  } else if (status & TWI_RXACK_bm) {
    i2c_stop(PANIO_ERR_NACK);
  } else {
    i2c_byte_sent();
  }
}
#else
#include <util/twi.h>

#define TWI_GO (_BV(TWINT) | _BV(TWEN) | _BV(TWIE))

static bool i2c_ready(void) { return TWCR & _BV(TWEN); }

static void i2c_enable(uint32_t freq_hz) {
  uint32_t period = F_CPU / freq_hz;
  uint32_t divider = period <= 16 ? 0 : (period - 16 + 1) / 2;
  TWSR = divider > 255 ? _BV(TWPS0) : 0;
  TWBR = (uint8_t)(divider > 255 ? (divider + 3) / 4 : divider);
  TWCR = _BV(TWEN);
}

/* A stop condition takes a few microseconds, unless SCL is stuck low. */
static bool i2c_begin(void) {
  for (uint8_t spins = 0; TWCR & _BV(TWSTO); spins++) {
    if (spins == 255) return false;
  }
  TWCR = TWI_GO | _BV(TWSTA);
  return true;
}

static void i2c_abort(void) {
  TWCR = 0;
  TWCR = _BV(TWEN);
}

static void i2c_stop(panio_err_t err) {
  TWCR = _BV(TWINT) | _BV(TWEN) | _BV(TWSTO);
  i2c_complete(err);
}

static void i2c_send_next(void) {
  if (i2c.tx_left > 0) {
    i2c.tx_left--;
    TWDR = *i2c.tx++;
    TWCR = TWI_GO;
  } else if (i2c.rx_left > 0) {
    TWCR = TWI_GO | _BV(TWSTA);
  } else {
    i2c_stop(PANIO_OK);
  }
}

ISR(TWI_vect) {
  i2c.timeout_ms = I2C_TIMEOUT_MS;
  switch (TW_STATUS) {
    case TW_START:
    case TW_REP_START:
      TWDR = (uint8_t)(i2c.addr << 1) | (i2c.tx_left == 0 ? TW_READ : TW_WRITE);
      TWCR = TWI_GO;
      break;
    case TW_MT_SLA_ACK:
    case TW_MT_DATA_ACK:
      i2c_send_next();
      break;
    case TW_MR_DATA_ACK:
      *i2c.rx++ = TWDR;
      i2c.rx_left--;
      /* fall through */
    case TW_MR_SLA_ACK:
      TWCR = i2c.rx_left > 1 ? TWI_GO | _BV(TWEA) : TWI_GO;
      break;
    case TW_MR_DATA_NACK:
      *i2c.rx = TWDR;
      i2c_stop(PANIO_OK);
      break;
    case TW_MT_SLA_NACK:
    case TW_MT_DATA_NACK:
    case TW_MR_SLA_NACK:
      i2c_stop(PANIO_ERR_NACK);
      break;
    case TW_MT_ARB_LOST:
      TWCR = _BV(TWINT) | _BV(TWEN);
      i2c_complete(PANIO_ERR_ARB);
      break;
    default:
      i2c_stop(PANIO_ERR_BUS);
      break;
  }
}
#endif

panio_err_t panio_hal_i2c_configure(uint8_t bus, uint8_t sda, uint8_t scl, uint32_t freq_hz) {
  if (bus != 0 || sda != PIN_SDA || scl != PIN_SCL || freq_hz < 10000) return PANIO_ERR_INVALID;
  if (i2c.owner != 0) return PANIO_ERR_BUSY;
  panio_hal_gpio_configure(sda, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  panio_hal_gpio_configure(scl, PANIO_GPIO_INPUT, PANIO_GPIO_PULL_UP);
  i2c_enable(freq_hz < 400000 ? freq_hz : 400000);
  return PANIO_OK;
}

static void i2c_complete(panio_err_t err) { panio_avr_complete(&i2c.owner, i2c.out_err, err); }

panio_err_t panio_hal_i2c_write_read_async(uint8_t bus, uint8_t addr, const uint8_t *tx,
                                           uint16_t tx_len, uint8_t *rx, uint16_t rx_len,
                                           uint8_t task_id, panio_err_t *out_err) {
  if (bus != 0 || addr > 0x7F || (tx_len == 0 && rx_len == 0)) return PANIO_ERR_INVALID;
  if (!i2c_ready()) return PANIO_ERR_INVALID;
  if (i2c.owner != 0) return PANIO_ERR_BUSY;
  i2c.tx = tx;
  i2c.tx_left = tx_len;
  i2c.rx = rx;
  i2c.rx_left = rx_len;
  i2c.addr = addr;
  i2c.out_err = out_err;
  i2c.timeout_ms = I2C_TIMEOUT_MS;
  i2c.owner = (uint8_t)(task_id + 1);
  if (i2c_begin()) return PANIO_OK;
  i2c.owner = 0;
  return PANIO_ERR_BUS;
}

panio_err_t panio_hal_i2c_write_async(uint8_t bus, uint8_t addr, const uint8_t *tx, uint16_t tx_len,
                                      uint8_t task_id, panio_err_t *out_err) {
  return panio_hal_i2c_write_read_async(bus, addr, tx, tx_len, NULL, 0, task_id, out_err);
}

panio_err_t panio_hal_i2c_read_async(uint8_t bus, uint8_t addr, uint8_t *rx, uint16_t rx_len,
                                     uint8_t task_id, panio_err_t *out_err) {
  return panio_hal_i2c_write_read_async(bus, addr, NULL, 0, rx, rx_len, task_id, out_err);
}

void panio_avr_i2c_tick(void) {
  if (i2c.owner == 0 || --i2c.timeout_ms > 0) return;
  i2c_abort();
  i2c_complete(PANIO_ERR_TIMEOUT);
}
