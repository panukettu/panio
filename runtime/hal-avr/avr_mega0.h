/* Register layer for ATmega4809 (megaAVR 0-series). Included once, by hal_avr.c. */

#define AVR_PORTS 6
enum { PORT_A, PORT_B, PORT_C, PORT_D, PORT_E, PORT_F };
#define UNBONDED NO_SLOT
static const uint8_t pin_slots[] PROGMEM = {
    SLOT(PORT_C, 5), SLOT(PORT_C, 4), SLOT(PORT_A, 0), SLOT(PORT_F, 5), SLOT(PORT_C, 6),
    SLOT(PORT_B, 2), SLOT(PORT_F, 4), SLOT(PORT_A, 1), SLOT(PORT_E, 3), SLOT(PORT_B, 0),
    SLOT(PORT_B, 1), SLOT(PORT_E, 0), SLOT(PORT_E, 1), SLOT(PORT_E, 2), SLOT(PORT_D, 0),
    SLOT(PORT_D, 1), SLOT(PORT_D, 2), SLOT(PORT_D, 3), SLOT(PORT_D, 4), SLOT(PORT_D, 5),
    SLOT(PORT_A, 2), SLOT(PORT_A, 3), UNBONDED,        UNBONDED,        UNBONDED,
    SLOT(PORT_D, 6), UNBONDED,        UNBONDED,        UNBONDED,        UNBONDED,
    UNBONDED,        UNBONDED,        SLOT(PORT_C, 0), SLOT(PORT_C, 1), SLOT(PORT_C, 2),
};

enum {
  PIN_SDA = 20,
  PIN_SCL = 21,
  PIN_MOSI = 32,
  PIN_MISO = 33,
  PIN_SCK = 34,
  PIN_SS = PANIO_PIN_NONE
};
enum { PIN_UART_RX = 0, PIN_UART_TX = 1 };

/* ---- Board bring-up ---- */

/* Weak, so that comparing it with 0 is not folded away. */
extern const uint8_t __vectors[] __attribute__((weak));

/* Reset always fetches address 0. With the application linked at 0x200 the boot section in front of
 * it is erased, so this jump lives there. The builder places .panio_reset and keeps it alive. */
__asm__(
    ".pushsection .panio_reset,\"ax\",@progbits\n"
    ".global panio_reset\n"
    "panio_reset: jmp __vectors\n"
    ".popsection\n");

static void avr_board_init(void) {
  _PROTECTED_WRITE(CLKCTRL.MCLKCTRLB, 0);
  /* The stock fuse BOOTEND=0x02 makes the CPU expect vectors at 0x200; IVSEL moves them to 0. */
  uint8_t vectors = __vectors == NULL ? CPUINT_IVSEL_bm : 0;
  _PROTECTED_WRITE(CPUINT.CTRLA, vectors);
  PORTMUX.USARTROUTEA = PORTMUX_USART1_ALT1_gc | PORTMUX_USART3_ALT1_gc;
  PORTMUX.TWISPIROUTEA = PORTMUX_SPI0_ALT1_gc;
  PORTMUX.TCAROUTEA = PORTMUX_TCA0_PORTB_gc;
  PORTMUX.TCBROUTEA = PORTMUX_TCB0_bm | PORTMUX_TCB1_bm;
}

static _Noreturn void mcu_reset(void) {
  cli();
  _PROTECTED_WRITE(RSTCTRL.SWRR, RSTCTRL_SWRE_bm);
  for (;;) {
  }
}

/* ---- Timebase: TCB3 interrupts every millisecond ---- */

#define TICK_VECTOR TCB3_INT_vect
#define CYCLES_PER_US (F_CPU / 1000000)

static volatile uint32_t clock_ms;

static void timebase_init(void) {
  TCB3.CCMP = F_CPU / 1000 - 1;
  TCB3.CTRLB = TCB_CNTMODE_INT_gc;
  TCB3.INTCTRL = TCB_CAPT_bm;
  TCB3.CTRLA = TCB_CLKSEL_CLKDIV1_gc | TCB_ENABLE_bm;
}

static void clock_advance(void) { clock_ms++; }
static bool tick_pending(void) { return TCB3.INTFLAGS & TCB_CAPT_bm; }
static void tick_clear(void) { TCB3.INTFLAGS = TCB_CAPT_bm; }

static uint32_t clock_us_locked(void) {
  uint16_t count = TCB3.CNT;
  uint32_t ms = clock_ms;
  if (tick_pending() && count < F_CPU / 2000) ms++;
  return ms * 1000 + count / CYCLES_PER_US;
}

/* ---- GPIO ---- */

static PORT_t *port_regs(uint8_t port) { return &PORTA + port; }
static uint8_t port_read(uint8_t port) { return port_regs(port)->IN; }
static volatile uint8_t *port_out(uint8_t port) { return &port_regs(port)->OUT; }
static volatile uint8_t *pin_control(avr_pin_t pin) {
  return &port_regs(pin.port)->PIN0CTRL + pin.bit;
}

static void pin_drive(avr_pin_t pin, bool level) {
  if (level) port_regs(pin.port)->OUTSET = pin.mask;
  else port_regs(pin.port)->OUTCLR = pin.mask;
}

static void pin_output(avr_pin_t pin) { port_regs(pin.port)->DIRSET = pin.mask; }
static void pin_release(avr_pin_t pin) { port_regs(pin.port)->DIRCLR = pin.mask; }
static bool pin_is_driven(avr_pin_t pin) { return port_regs(pin.port)->DIR & pin.mask; }
static bool pin_latch(avr_pin_t pin) { return *port_out(pin.port) & pin.mask; }

static void pin_pull_up(avr_pin_t pin, bool on) {
  uint8_t sense = *pin_control(pin) & PORT_ISC_gm;
  *pin_control(pin) = sense | (on ? PORT_PULLUPEN_bm : 0);
}

ISR(PORTA_PORT_vect) { scan_edges(); }
ISR(PORTB_PORT_vect, ISR_ALIASOF(PORTA_PORT_vect));
ISR(PORTC_PORT_vect, ISR_ALIASOF(PORTA_PORT_vect));
ISR(PORTD_PORT_vect, ISR_ALIASOF(PORTA_PORT_vect));
ISR(PORTE_PORT_vect, ISR_ALIASOF(PORTA_PORT_vect));
ISR(PORTF_PORT_vect, ISR_ALIASOF(PORTA_PORT_vect));

#define EDGES_POLLED false

static void edge_irq(avr_pin_t pin, bool on) {
  uint8_t pull = *pin_control(pin) & PORT_PULLUPEN_bm;
  *pin_control(pin) = pull | (on ? PORT_ISC_BOTHEDGES_gc : PORT_ISC_INTDISABLE_gc);
}

/* Runs before the levels are sampled, so that a later edge raises a new interrupt. */
static void edges_ack(void) {
  for (uint8_t port = 0; port < AVR_PORTS; port++) port_regs(port)->INTFLAGS = 0xFF;
}

/* ---- PWM: D5, D9, D10 on TCA0; D3, D6 on 8-bit TCB1, TCB0 clocked by the TCA0 prescaler ---- */

#define TCA_DIV64_HZ (F_CPU / 64)
#define TCB_MAX_STEPS 255
#define PWM_CLAIM(pin) ((uint8_t)_BV((pin) - 3))
#define TCA_CLAIMS (PWM_CLAIM(5) | PWM_CLAIM(9) | PWM_CLAIM(10))
#define TCB_CLAIMS (PWM_CLAIM(3) | PWM_CLAIM(6))

static uint8_t pwm_claimed; /* bit = pin - 3 */

static bool pwm_capable(uint8_t pin) {
  return pin >= 3 && pin <= 10 && ((TCA_CLAIMS | TCB_CLAIMS) & PWM_CLAIM(pin));
}

static bool pwm_on_tcb(uint8_t pin) { return TCB_CLAIMS & PWM_CLAIM(pin); }
static TCB_t *tcb_of(uint8_t pin) { return pin == 3 ? &TCB1 : &TCB0; }
static uint8_t tca_enable_mask(uint8_t pin) {
  return pin == 9 ? TCA_SINGLE_CMP0EN_bm : pin == 10 ? TCA_SINGLE_CMP1EN_bm : TCA_SINGLE_CMP2EN_bm;
}

static panio_err_t tcb_setup(uint8_t pin, uint32_t freq_hz) {
  uint8_t clock = TCB_CLKSEL_CLKTCA_gc;
  uint32_t steps = TCA_DIV64_HZ / freq_hz;
  if (steps < 32) {
    clock = TCB_CLKSEL_CLKDIV2_gc;
    steps = F_CPU / 2 / freq_hz;
  }
  if (steps < 2 || steps > 2 * TCB_MAX_STEPS) return PANIO_ERR_INVALID;
  if (steps > TCB_MAX_STEPS) steps = TCB_MAX_STEPS;
  if (clock == TCB_CLKSEL_CLKTCA_gc) {
    bool tca_fast = (pwm_claimed & TCA_CLAIMS) && TCA0.SINGLE.CTRLA == TCA_SINGLE_ENABLE_bm;
    if (tca_fast) return PANIO_ERR_BUSY;
    TCA0.SINGLE.CTRLA = TCA_SINGLE_CLKSEL_DIV64_gc | TCA_SINGLE_ENABLE_bm;
  }
  TCB_t *tcb = tcb_of(pin);
  tcb->CTRLA = 0;
  tcb->CTRLB = TCB_CNTMODE_PWM8_gc;
  tcb->CCMP = (uint16_t)(steps - 1);
  tcb->CTRLA = clock | TCB_ENABLE_bm;
  return PANIO_OK;
}

static panio_err_t tca_setup(uint8_t pin, uint32_t freq_hz) {
  uint8_t control = TCA_SINGLE_CLKSEL_DIV64_gc | TCA_SINGLE_ENABLE_bm;
  uint32_t steps = TCA_DIV64_HZ / freq_hz;
  if (steps < 32) {
    control = TCA_SINGLE_CLKSEL_DIV1_gc | TCA_SINGLE_ENABLE_bm;
    steps = F_CPU / freq_hz;
  }
  if (steps < 2 || steps > 65535) return PANIO_ERR_INVALID;
  bool shared = pwm_claimed & TCA_CLAIMS & ~PWM_CLAIM(pin);
  if (shared && TCA0.SINGLE.PER != steps - 1) return PANIO_ERR_BUSY;
  bool clocks_tcb = pwm_claimed & TCB_CLAIMS;
  if ((shared || clocks_tcb) && TCA0.SINGLE.CTRLA != control) return PANIO_ERR_BUSY;
  if (shared) return PANIO_OK;
  TCA0.SINGLE.CTRLB = TCA_SINGLE_WGMODE_SINGLESLOPE_gc;
  TCA0.SINGLE.PER = (uint16_t)(steps - 1);
  TCA0.SINGLE.CNT = 0;
  TCA0.SINGLE.CTRLA = control;
  return PANIO_OK;
}

static panio_err_t pwm_claim(uint8_t pin, uint32_t freq_hz) {
  if (!pwm_capable(pin)) return PANIO_ERR_INVALID;
  panio_err_t err = pwm_on_tcb(pin) ? tcb_setup(pin, freq_hz) : tca_setup(pin, freq_hz);
  if (err == PANIO_OK) pwm_claimed |= PWM_CLAIM(pin);
  return err;
}

/* Returns false when the pin should be held low instead. */
static bool pwm_apply(uint8_t pin, uint16_t duty) {
  if (!pwm_capable(pin) || (pwm_claimed & PWM_CLAIM(pin)) == 0) return true;
  if (pwm_on_tcb(pin)) {
    TCB_t *tcb = tcb_of(pin);
    uint8_t top = tcb->CCMPL;
    tcb->CCMP = (uint16_t)(pwm_level(duty, top + 1u) << 8) | top;
    tcb->CTRLB = TCB_CNTMODE_PWM8_gc | (duty != 0 ? TCB_CCMPEN_bm : 0);
    return duty != 0;
  }
  uint16_t level = (uint16_t)pwm_level(duty, TCA0.SINGLE.PER + 1ul);
  if (pin == 9) TCA0.SINGLE.CMP0BUF = level;
  else if (pin == 10) TCA0.SINGLE.CMP1BUF = level;
  else TCA0.SINGLE.CMP2BUF = level;
  if (duty != 0) TCA0.SINGLE.CTRLB |= tca_enable_mask(pin);
  else TCA0.SINGLE.CTRLB &= (uint8_t)~tca_enable_mask(pin);
  return duty != 0;
}

static void pwm_release(uint8_t pin) {
  if (!pwm_capable(pin) || (pwm_claimed & PWM_CLAIM(pin)) == 0) return;
  if (pwm_on_tcb(pin)) tcb_of(pin)->CTRLB = TCB_CNTMODE_PWM8_gc;
  else TCA0.SINGLE.CTRLB &= (uint8_t)~tca_enable_mask(pin);
  pwm_claimed &= (uint8_t)~PWM_CLAIM(pin);
}

/* ---- ADC ---- */

static uint8_t adc_channel(uint8_t pin) { return pin >= 14 && pin <= 19 ? pin - 14 : NO_CHANNEL; }

static void adc_start(uint8_t channel) {
  ADC0.CTRLC = ADC_SAMPCAP_bm | ADC_REFSEL_VDDREF_gc | ADC_PRESC_DIV16_gc;
  ADC0.MUXPOS = channel;
  ADC0.INTCTRL = ADC_RESRDY_bm;
  ADC0.CTRLA = ADC_RESSEL_10BIT_gc | ADC_ENABLE_bm;
  ADC0.COMMAND = ADC_STCONV_bm;
}

/* Reading RES clears the interrupt flag. */
ISR(ADC0_RESRDY_vect) { adc_complete(ADC0.RES); }

/* ---- I2C ---- */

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

/* ---- SPI ---- */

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

/* ---- UART: USART1 on D0/D1, the log on USART3 behind the on-board USB bridge ---- */

#define LOG_SHARES_UART 0

static bool uart_ready(void) { return USART1.CTRLB & USART_RXEN_bm; }
static bool log_ready(void) { return USART3.CTRLB & USART_TXEN_bm; }

static bool usart_set_baud(USART_t *usart, uint32_t baud) {
  int32_t divider = (int32_t)((F_CPU * 8 / baud + 1) / 2);
  divider += divider * (int8_t)SIGROW.OSC16ERR5V / 1024;
  if (divider < 64 || divider > 65535) return false;
  usart->BAUD = (uint16_t)divider;
  return true;
}

static bool uart_enable(uint32_t baud) {
  if (!usart_set_baud(&USART1, baud)) return false;
  USART1.CTRLA |= USART_RXCIE_bm;
  USART1.CTRLB = USART_RXEN_bm | USART_TXEN_bm;
  return true;
}

static void log_enable(void) {
  PORTB.OUTSET = PIN4_bm;
  PORTB.DIRSET = PIN4_bm;
  usart_set_baud(&USART3, LOG_BAUD);
  USART3.CTRLB = USART_TXEN_bm;
}

static void uart_tx_irq(bool on) {
  if (on) USART1.CTRLA |= USART_DREIE_bm;
  else USART1.CTRLA &= (uint8_t)~USART_DREIE_bm;
}

static void uart_send(uint8_t byte) { USART1.TXDATAL = byte; }
static void log_tx_irq(bool on) { USART3.CTRLA = on ? USART_DREIE_bm : 0; }
/* Cleared first, TXCIF could be set again by the previous byte ending before this one is written. */
static void log_send(uint8_t byte) {
  USART3.TXDATAL = byte;
  USART3.STATUS = USART_TXCIF_bm;
  log_active = true;
}
static bool log_can_send(void) { return USART3.STATUS & USART_DREIF_bm; }
static bool log_sent(void) { return USART3.STATUS & USART_TXCIF_bm; }

ISR(USART1_DRE_vect) { uart_service(); }
ISR(USART3_DRE_vect) { log_service(); }

ISR(USART1_RXC_vect) {
  uint8_t status = USART1.RXDATAH;
  uint8_t byte = USART1.RXDATAL;
  if (status & USART_FERR_bm) uart_receive_error(PANIO_ERR_FRAMING);
  else uart_receive(byte);
  if (status & USART_BUFOVF_bm) uart_receive_error(PANIO_ERR_OVERRUN);
}

/* ---- WS2812 ---- */

/* st takes one cycle here and two on classic AVR. */
#define WS_STORE_PAD "nop\n"
