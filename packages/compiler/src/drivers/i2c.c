/* @snippet panio_i2c_error */
static uint8_t panio_i2c_error(panio_err_t err) {
  switch (err) {
    case PANIO_ERR_NACK:
      return PANIO_SYM_nack;
    case PANIO_ERR_TIMEOUT:
      return PANIO_SYM_timeout;
    case PANIO_ERR_ARB:
      return PANIO_SYM_arbitration_lost;
    default:
      return PANIO_SYM_bus_error;
  }
}
