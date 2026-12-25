/* ST7789, BME280, NeoPixel and a dimmed LED on a pico. */
#include "harness.h"

/* Calibration and samples of a real chip, from the pimoroni/bme280-python test suite. */
static const int16_t WORDS[] = {28009, 25654, 50,  (int16_t)39145, -10750, 3024,
                                5667,  -120,  -7,  15500,          -14600, 6000};
static const uint8_t HUMIDITY[] = {0x78, 0x01, 0, 0x11, 0x2E, 0x03, 30};
static const uint8_t SAMPLES[] = {0x4F, 0xCA, 0x00, 0x81, 0x32, 0x70, 0x76, 0x49};

static void check_sensor(panio_rt_t *rt) {
  mock.i2c_reply[0] = 0x60;
  mock_run_for(rt, 0);
  memcpy(mock.i2c_reply, WORDS, sizeof WORDS);
  mock.i2c_reply[25] = 75;
  mock_run_for(rt, 1);
  memcpy(mock.i2c_reply, HUMIDITY, sizeof HUMIDITY);
  mock_run_for(rt, 1);
  memcpy(mock.i2c_reply, SAMPLES, sizeof SAMPLES);
  mock_run_for(rt, 20);
  CHECK(mock.i2c_addr == 0x76);
  CHECK_LOG("24.79 C 1006.6 hPa 68.67 %");
}

static void check_display(panio_rt_t *rt) {
  mock_run_for(rt, 400);
  /* Seven init commands (two with data), then the window and 8x4 pixels. */
  const uint8_t window[] = {0x2A, 0, 0, 0, 7, 0x2B, 0, 20, 0, 23, 0x2C};
  size_t pixels = 9 + sizeof window;
  CHECK(mock.spi_tx.len == pixels + 8 * 4 * 2);
  CHECK(memcmp(&mock.spi_tx.bytes[9], window, sizeof window) == 0);
  /* Red with a green pixel at (1, 0), big-endian. */
  const uint8_t first[] = {0xF8, 0x00, 0x07, 0xE0, 0xF8, 0x00};
  CHECK(memcmp(&mock.spi_tx.bytes[pixels], first, sizeof first) == 0);
  CHECK(mock.levels[22]); /* backlight */
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  panio_rt_t *rt = panio_app_rt0();
  check_sensor(rt);
  check_display(rt);
  const uint8_t strip[] = {0, 0, 0, 0, 255, 0, 1, 2, 3};
  CHECK(mock.neopixel_tx.len == sizeof strip);
  CHECK(memcmp(mock.neopixel_tx.bytes, strip, sizeof strip) == 0);
  CHECK(mock.duty[25] == 16384);
  mock.i2c_result = PANIO_ERR_NACK;
  mock_run_for(rt, 1000);
  CHECK_LOG("nack");
  return 0;
}
