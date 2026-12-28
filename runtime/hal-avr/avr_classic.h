/* Register layer for ATmega328P and ATmega32U4. Included once, by hal_avr.c. */

#include <avr/wdt.h>
#include <util/twi.h>

#if defined(__AVR_ATmega328P__)

#define AVR_PORTS 3
enum { PORT_B, PORT_C, PORT_D };
static const uint8_t pin_slots[] PROGMEM = {
    SLOT(PORT_D, 0), SLOT(PORT_D, 1), SLOT(PORT_D, 2), SLOT(PORT_D, 3), SLOT(PORT_D, 4),
    SLOT(PORT_D, 5), SLOT(PORT_D, 6), SLOT(PORT_D, 7), SLOT(PORT_B, 0), SLOT(PORT_B, 1),
    SLOT(PORT_B, 2), SLOT(PORT_B, 3), SLOT(PORT_B, 4), SLOT(PORT_B, 5), SLOT(PORT_C, 0),
    SLOT(PORT_C, 1), SLOT(PORT_C, 2), SLOT(PORT_C, 3), SLOT(PORT_C, 4), SLOT(PORT_C, 5),
};

enum { PIN_SDA = 18, PIN_SCL = 19, PIN_MOSI = 11, PIN_MISO = 12, PIN_SCK = 13, PIN_SS = 10 };

#define USART_RX_VECTOR USART_RX_vect
#define USART_UDRE_VECTOR USART_UDRE_vect
#define UART_STATUS UCSR0A
#define UART_CONTROL UCSR0B
#define UART_FORMAT UCSR0C
#define UART_DIVIDER UBRR0
#define UART_DATA UDR0

#elif defined(__AVR_ATmega32U4__)

#define AVR_PORTS 5
enum { PORT_B, PORT_C, PORT_D, PORT_E, PORT_F };
static const uint8_t pin_slots[] PROGMEM = {
    SLOT(PORT_D, 2), SLOT(PORT_D, 3), SLOT(PORT_D, 1), SLOT(PORT_D, 0), SLOT(PORT_D, 4),
    SLOT(PORT_C, 6), SLOT(PORT_D, 7), SLOT(PORT_E, 6), SLOT(PORT_B, 4), SLOT(PORT_B, 5),
    SLOT(PORT_B, 6), SLOT(PORT_B, 7), SLOT(PORT_D, 6), SLOT(PORT_C, 7), SLOT(PORT_B, 3),
    SLOT(PORT_B, 1), SLOT(PORT_B, 2), SLOT(PORT_B, 0), SLOT(PORT_F, 7), SLOT(PORT_F, 6),
    SLOT(PORT_F, 5), SLOT(PORT_F, 4), SLOT(PORT_F, 1), SLOT(PORT_F, 0),
};

enum { PIN_SDA = 2, PIN_SCL = 3, PIN_MOSI = 16, PIN_MISO = 14, PIN_SCK = 15, PIN_SS = 17 };

#define USART_RX_VECTOR USART1_RX_vect
#define USART_UDRE_VECTOR USART1_UDRE_vect
#define UART_STATUS UCSR1A
#define UART_CONTROL UCSR1B
#define UART_FORMAT UCSR1C
#define UART_DIVIDER UBRR1
#define UART_DATA UDR1

#endif

enum { PIN_UART_RX = 0, PIN_UART_TX = 1 };

/* USART bit positions are identical in every classic USART. */
enum { BIT_U2X = 1, BIT_DOR = 3, BIT_FE = 4, BIT_UDRE = 5, BIT_TXC = 6 };
enum { BIT_TXEN = 3, BIT_RXEN = 4, BIT_UDRIE = 5, BIT_RXCIE = 7 };

/* ---- Board bring-up ---- */

static void avr_board_init(void) {
#if defined(__AVR_ATmega32U4__)
  /* Caterina jumps to the application with its USB interrupts still armed. */
  UDIEN = 0;
  UDINT = 0;
  USBCON = _BV(FRZCLK);
  PLLCSR = 0;
  TIMSK1 = 0;
#endif
}

/* The watchdog stays on at 15 ms after it reset the chip, so it is stopped before main. That needs
 * the reset flags cleared; GPIOR0 keeps them for panio_hal_wake_reason. */
__attribute__((naked, used, section(".init3"))) static void watchdog_stop(void) {
  GPIOR0 = MCUSR;
  MCUSR = 0;
  wdt_disable();
}

static _Noreturn void mcu_reset(void) {
  cli();
  wdt_enable(WDTO_15MS);
  for (;;) {
  }
}

/* ---- Timebase: Timer0 overflows every 1.024 ms and keeps OC0A/OC0B usable for PWM ---- */

#define TICK_VECTOR TIMER0_OVF_vect

static volatile uint32_t clock_ms;
static volatile uint32_t clock_overflows;
static uint8_t clock_fraction; /* 1/125 ms */

static void timebase_init(void) {
  TCCR0A = _BV(WGM01) | _BV(WGM00);
  TCCR0B = _BV(CS01) | _BV(CS00);
  TIMSK0 = _BV(TOIE0);
}

static void clock_advance(void) {
  clock_overflows++;
  clock_ms++;
  clock_fraction += 3;
  if (clock_fraction < 125) return;
  clock_fraction -= 125;
  clock_ms++;
}

static bool tick_pending(void) { return TIFR0 & _BV(TOV0); }
static void tick_clear(void) { TIFR0 = _BV(TOV0); }

static uint32_t clock_us_locked(void) {
  uint8_t count = TCNT0;
  uint32_t overflows = clock_overflows;
  if (tick_pending() && count < 255) overflows++;
  return ((overflows << 8) | count) * 4;
}

/* ---- GPIO ---- */

static uint8_t pulled_up[AVR_PORTS]; /* pull-ups to restore when an open-drain pin is released */

/* PINx, DDRx and PORTx are adjacent, and the ports follow each other from PORTB. */
static volatile uint8_t *port_regs(uint8_t port) { return &PINB + 3 * port; }
static uint8_t port_read(uint8_t port) { return port_regs(port)[0]; }
static volatile uint8_t *port_out(uint8_t port) { return &port_regs(port)[2]; }

static void set_bits(volatile uint8_t *reg, uint8_t mask, bool on) {
  if (on) *reg |= mask;
  else *reg &= (uint8_t)~mask;
}

static void pin_drive(avr_pin_t pin, bool level) { set_bits(port_out(pin.port), pin.mask, level); }
static void pin_output(avr_pin_t pin) { set_bits(&port_regs(pin.port)[1], pin.mask, true); }

static void pin_release(avr_pin_t pin) {
  set_bits(&port_regs(pin.port)[1], pin.mask, false);
  set_bits(port_out(pin.port), pin.mask, pulled_up[pin.port] & pin.mask);
}

static void pin_pull_up(avr_pin_t pin, bool on) { set_bits(&pulled_up[pin.port], pin.mask, on); }
static bool pin_is_driven(avr_pin_t pin) { return port_regs(pin.port)[1] & pin.mask; }
static bool pin_latch(avr_pin_t pin) { return *port_out(pin.port) & pin.mask; }

#if defined(__AVR_ATmega328P__)

ISR(PCINT0_vect) { scan_edges(); }
ISR(PCINT1_vect, ISR_ALIASOF(PCINT0_vect));
ISR(PCINT2_vect, ISR_ALIASOF(PCINT0_vect));

#define EDGES_POLLED false

static void edge_irq(avr_pin_t pin, bool on) {
  set_bits(&PCMSK0 + pin.port, pin.mask, on);
  if (on) PCICR |= _BV(pin.port);
}

static uint8_t arm_wake_pin(avr_pin_t pin, bool level) {
  (void)level;
  edge_irq(pin, true);
  return SLEEP_MODE_PWR_DOWN;
}

#else

/* Only PORTB, PD0-PD3 and PE6 can interrupt; edges on other pins are sampled on every tick. */
ISR(PCINT0_vect) { scan_edges(); }
ISR(INT0_vect, ISR_ALIASOF(PCINT0_vect));
ISR(INT1_vect, ISR_ALIASOF(PCINT0_vect));
ISR(INT2_vect, ISR_ALIASOF(PCINT0_vect));
ISR(INT3_vect, ISR_ALIASOF(PCINT0_vect));
ISR(INT6_vect, ISR_ALIASOF(PCINT0_vect));

static bool edges_polled;
#define EDGES_POLLED edges_polled

static void edge_irq(avr_pin_t pin, bool on) {
  if (pin.port == PORT_B) {
    set_bits(&PCMSK0, pin.mask, on);
    PCICR = _BV(PCIE0);
  } else if (pin.port == PORT_D && pin.mask < _BV(4)) {
    EICRA = _BV(ISC00) | _BV(ISC10) | _BV(ISC20) | _BV(ISC30);
    set_bits(&EIMSK, pin.mask, on);
  } else if (pin.port == PORT_E) {
    EICRB = _BV(ISC60);
    set_bits(&EIMSK, _BV(INT6), on);
  } else if (on) {
    edges_polled = true;
  }
}

/* Returns the deepest sleep that the pin can end. Power-down detects changes on PORTB and a low
 * level on INT0-INT3 and INT6. For the rest, Timer0 wakes the CPU every millisecond to look. */
static uint8_t arm_wake_pin(avr_pin_t pin, bool level) {
  if (pin.port == PORT_B) {
    edge_irq(pin, true);
    return SLEEP_MODE_PWR_DOWN;
  }
  bool has_int = pin.port == PORT_E || (pin.port == PORT_D && pin.mask < _BV(4));
  if (level || !has_int) {
    TIMSK0 = _BV(TOIE0);
    return SLEEP_MODE_IDLE;
  }
  EICRA = EICRB = 0;
  EIMSK = pin.port == PORT_E ? _BV(INT6) : pin.mask;
  return SLEEP_MODE_PWR_DOWN;
}

#endif

static void edges_ack(void) {}

static void irqs_stop(void) {
  UART_CONTROL = ADCSRA = SPCR = TWCR = 0;
  TIMSK0 = TIMSK1 = 0;
  PCICR = EIMSK = PCMSK0 = 0;
#if defined(__AVR_ATmega328P__)
  PCMSK1 = PCMSK2 = 0;
#endif
  PCIFR = 0xFF;
  EIFR = 0xFF;
}

/* ---- PWM ---- */

typedef struct {
  uint8_t pin;
  uint8_t timer;
  uint8_t connect; /* COMnx1 */
  uint8_t control; /* address of the register holding COMnx1 */
  uint8_t compare; /* address of OCRnx */
} pwm_channel_t;

#define PWM_CHANNEL(pin, timer, com, control, ocr) \
  {pin, timer, _BV(com), (uint8_t)_SFR_MEM_ADDR(control), (uint8_t)_SFR_MEM_ADDR(ocr)}

static const pwm_channel_t pwm_channels[] PROGMEM = {
#if defined(__AVR_ATmega328P__)
    PWM_CHANNEL(3, 2, COM2B1, TCCR2A, OCR2B),  PWM_CHANNEL(5, 0, COM0B1, TCCR0A, OCR0B),
    PWM_CHANNEL(6, 0, COM0A1, TCCR0A, OCR0A),  PWM_CHANNEL(9, 1, COM1A1, TCCR1A, OCR1A),
    PWM_CHANNEL(10, 1, COM1B1, TCCR1A, OCR1B), PWM_CHANNEL(11, 2, COM2A1, TCCR2A, OCR2A),
#else
    PWM_CHANNEL(3, 0, COM0B1, TCCR0A, OCR0B),  PWM_CHANNEL(5, 3, COM3A1, TCCR3A, OCR3A),
    PWM_CHANNEL(6, 4, COM4D1, TCCR4C, OCR4D),  PWM_CHANNEL(9, 1, COM1A1, TCCR1A, OCR1A),
    PWM_CHANNEL(10, 1, COM1B1, TCCR1A, OCR1B), PWM_CHANNEL(11, 1, COM1C1, TCCR1A, OCR1C),
    PWM_CHANNEL(13, 4, COM4A1, TCCR4A, OCR4A),
#endif
};
#define PWM_CHANNELS (sizeof pwm_channels / sizeof pwm_channels[0])

static uint8_t pwm_claimed; /* bit = index into pwm_channels */

static uint8_t pwm_find(uint8_t pin, pwm_channel_t *channel) {
  uint8_t index = 0;
  for (; index < PWM_CHANNELS; index++) {
    memcpy_P(channel, &pwm_channels[index], sizeof *channel);
    if (channel->pin == pin) break;
  }
  return index;
}

static bool pwm_timer_shared(uint8_t index, uint8_t timer) {
  for (uint8_t other = 0; other < PWM_CHANNELS; other++) {
    if (other == index || (pwm_claimed & _BV(other)) == 0) continue;
    if (pgm_read_byte(&pwm_channels[other].timer) == timer) return true;
  }
  return false;
}

bool panio_avr_timer1_pwm_claimed(void) { return pwm_timer_shared(PWM_CHANNELS, 1); }

/* The nearest of several fixed frequencies must be within an octave of the requested one. */
static bool near_octave(uint32_t actual_hz, uint32_t freq_hz) {
  return freq_hz <= actual_hz * 2 && freq_hz >= actual_hz / 2;
}

static panio_err_t pwm_timer0(uint32_t freq_hz) {
  return near_octave(F_CPU / 64 / 256, freq_hz) ? PANIO_OK : PANIO_ERR_INVALID;
}

/* ICRn accepts writes only in a mode that uses it as top, so the mode is set with the clock stopped.
 * The counter restarts from 0: one above the new top would run on to 65535 first. */
static panio_err_t pwm_timer16(volatile uint8_t *control, volatile uint16_t *top,
                               volatile uint16_t *counter, bool shared, uint32_t freq_hz) {
  if (control == &TCCR1A && (TIMSK1 & _BV(OCIE1A))) return PANIO_ERR_BUSY;
  static const uint8_t shifts[] PROGMEM = {0, 3, 6, 8, 10};
  for (uint8_t i = 0; i < sizeof shifts; i++) {
    uint32_t steps = (F_CPU >> pgm_read_byte(&shifts[i])) / freq_hz;
    if (steps > 65535) continue;
    if (steps < 2) return PANIO_ERR_INVALID;
    uint8_t stopped = _BV(WGM13) | _BV(WGM12);
    uint8_t mode = stopped | (uint8_t)(i + 1);
    if (shared) return *top == steps - 1 && control[1] == mode ? PANIO_OK : PANIO_ERR_BUSY;
    control[1] = stopped;
    control[0] = _BV(WGM11);
    *top = (uint16_t)(steps - 1);
    *counter = 0;
    control[1] = mode;
    return PANIO_OK;
  }
  return PANIO_ERR_INVALID;
}

#if defined(__AVR_ATmega328P__)

static panio_err_t pwm_timer2(bool shared, uint32_t freq_hz) {
  static const uint8_t shifts[] PROGMEM = {0, 3, 5, 6, 7, 8, 10};
  for (uint8_t i = 0; i < sizeof shifts; i++) {
    uint32_t actual_hz = (F_CPU / 256) >> pgm_read_byte(&shifts[i]);
    if (actual_hz > freq_hz + freq_hz / 2 && i + 1u < sizeof shifts) continue;
    if (!near_octave(actual_hz, freq_hz)) return PANIO_ERR_INVALID;
    if (shared) return TCCR2B == i + 1 ? PANIO_OK : PANIO_ERR_BUSY;
    TCCR2A = _BV(WGM21) | _BV(WGM20);
    TCCR2B = (uint8_t)(i + 1);
    return PANIO_OK;
  }
  return PANIO_ERR_INVALID;
}

static panio_err_t pwm_timer_setup(uint8_t timer, bool shared, uint32_t freq_hz) {
  if (timer == 0) return pwm_timer0(freq_hz);
  if (timer == 1) return pwm_timer16(&TCCR1A, &ICR1, &TCNT1, shared, freq_hz);
  return pwm_timer2(shared, freq_hz);
}

#else

static panio_err_t pwm_timer4(bool shared, uint32_t freq_hz) {
  for (uint8_t shift = 0; shift < 15; shift++) {
    uint32_t actual_hz = (F_CPU / 256) >> shift;
    if (actual_hz > freq_hz + freq_hz / 2 && shift < 14) continue;
    if (!near_octave(actual_hz, freq_hz)) return PANIO_ERR_INVALID;
    if (shared) return TCCR4B == shift + 1 ? PANIO_OK : PANIO_ERR_BUSY;
    TCCR4A = _BV(PWM4A);
    TCCR4C = _BV(PWM4D);
    TCCR4D = 0;
    TC4H = 0;
    OCR4C = 255;
    TCCR4B = (uint8_t)(shift + 1);
    return PANIO_OK;
  }
  return PANIO_ERR_INVALID;
}

static panio_err_t pwm_timer_setup(uint8_t timer, bool shared, uint32_t freq_hz) {
  if (timer == 0) return pwm_timer0(freq_hz);
  if (timer == 1) return pwm_timer16(&TCCR1A, &ICR1, &TCNT1, shared, freq_hz);
  if (timer == 3) return pwm_timer16(&TCCR3A, &ICR3, &TCNT3, shared, freq_hz);
  return pwm_timer4(shared, freq_hz);
}

#endif

static panio_err_t pwm_claim(uint8_t pin, uint32_t freq_hz) {
  pwm_channel_t channel;
  uint8_t index = pwm_find(pin, &channel);
  if (index == PWM_CHANNELS) return PANIO_ERR_INVALID;
  bool shared = pwm_timer_shared(index, channel.timer);
  panio_err_t err = pwm_timer_setup(channel.timer, shared, freq_hz);
  if (err == PANIO_OK) pwm_claimed |= _BV(index);
  return err;
}

static uint32_t pwm_steps(uint8_t timer) {
  if (timer == 1) return ICR1 + 1ul;
#if defined(__AVR_ATmega32U4__)
  if (timer == 3) return ICR3 + 1ul;
#endif
  return 256;
}

/* Returns false when the pin should be held low instead: fast PWM cannot output 0%. */
static bool pwm_apply(uint8_t pin, uint16_t duty) {
  pwm_channel_t channel;
  uint8_t index = pwm_find(pin, &channel);
  if (index == PWM_CHANNELS || (pwm_claimed & _BV(index)) == 0) return true;
  uint16_t compare = (uint16_t)(pwm_level(duty, pwm_steps(channel.timer)) - 1);
  bool wide = channel.timer == 1 || channel.timer == 3;
  if (duty != 0 && wide) *(volatile uint16_t *)(uint16_t)channel.compare = compare;
  if (duty != 0 && !wide) _SFR_MEM8(channel.compare) = (uint8_t)compare;
  set_bits(&_SFR_MEM8(channel.control), channel.connect, duty != 0);
  return duty != 0;
}

static void pwm_release(uint8_t pin) {
  pwm_channel_t channel;
  uint8_t index = pwm_find(pin, &channel);
  if (index == PWM_CHANNELS || (pwm_claimed & _BV(index)) == 0) return;
  set_bits(&_SFR_MEM8(channel.control), channel.connect, false);
  pwm_claimed &= (uint8_t)~_BV(index);
}

/* ---- ADC ---- */

static uint8_t adc_channel(uint8_t pin) {
#if defined(__AVR_ATmega328P__)
  return pin >= 14 && pin <= 21 ? pin - 14 : NO_CHANNEL;
#else
  static const uint8_t channels[] PROGMEM = {
      NO_CHANNEL, NO_CHANNEL, NO_CHANNEL, NO_CHANNEL, 8, NO_CHANNEL, 10,         NO_CHANNEL,
      11,         12,         13,         NO_CHANNEL, 9, NO_CHANNEL, NO_CHANNEL, NO_CHANNEL,
      NO_CHANNEL, NO_CHANNEL, 7,          6,          5, 4,          1,          0};
  return pin < sizeof channels ? pgm_read_byte(&channels[pin]) : NO_CHANNEL;
#endif
}

static void adc_start(uint8_t channel) {
  ADMUX = _BV(REFS0) | (channel & 7);
#if defined(__AVR_ATmega32U4__)
  ADCSRB = channel & 8 ? _BV(MUX5) : 0;
#endif
  ADCSRA = _BV(ADEN) | _BV(ADSC) | _BV(ADIE) | _BV(ADPS2) | _BV(ADPS1) | _BV(ADPS0);
}

ISR(ADC_vect) { adc_complete(ADC); }

/* ---- I2C ---- */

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

/* ---- SPI ---- */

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

/* ---- UART: async writes and the log share one USART ---- */

#define LOG_SHARES_UART 1

static bool uart_ready(void) { return UART_CONTROL & _BV(BIT_RXEN); }
static bool log_ready(void) { return UART_CONTROL & _BV(BIT_TXEN); }

static bool usart_set_baud(uint32_t baud) {
  uint32_t divider = (F_CPU / 4 / baud - 1) / 2;
  if (divider > 4095) return false;
  UART_DIVIDER = (uint16_t)divider;
  UART_STATUS = _BV(BIT_U2X);
  UART_FORMAT = _BV(2) | _BV(1); /* 8N1 */
  return true;
}

static bool uart_enable(uint32_t baud) {
  if (!usart_set_baud(baud)) return false;
  UART_CONTROL |= _BV(BIT_RXCIE) | _BV(BIT_RXEN) | _BV(BIT_TXEN);
  return true;
}

static void log_enable(void) {
  usart_set_baud(LOG_BAUD);
  UART_CONTROL |= _BV(BIT_TXEN);
}

static void uart_tx_irq(bool on) { set_bits(&UART_CONTROL, _BV(BIT_UDRIE), on); }
static void uart_send(uint8_t byte) { UART_DATA = byte; }
static void log_tx_irq(bool on) { uart_tx_irq(on); }
/* Cleared first, TXC could be set again by the previous byte ending before this one is written. */
static void log_send(uint8_t byte) {
  uart_send(byte);
  UART_STATUS = _BV(BIT_U2X) | _BV(BIT_TXC);
  log_active = true;
}
static bool log_can_send(void) { return UART_STATUS & _BV(BIT_UDRE); }
static bool log_sent(void) { return UART_STATUS & _BV(BIT_TXC); }

ISR(USART_UDRE_VECTOR) { log_service(); }

ISR(USART_RX_VECTOR) {
  uint8_t status = UART_STATUS;
  uint8_t byte = UART_DATA;
  if (status & _BV(BIT_FE)) uart_receive_error(PANIO_ERR_FRAMING);
  else uart_receive(byte);
  if (status & _BV(BIT_DOR)) uart_receive_error(PANIO_ERR_OVERRUN);
}

/* ---- WS2812 ---- */

#define WS_STORE_PAD ""
