/* Runs a program of track-b-part1.test.ts until it sleeps or RUN_MS are over. Prints what the HAL
 * has seen, one line for each device, and what the program logged last. The test defines:
 * WAKE       why the board has started
 * FRAME      the bytes of each picture that the camera takes
 * SD_RESULT  how each operation of the card ends that starts after the first one
 * SHOW_HEAP  to print how much of the heap is in use in the end */
#include "harness.h"
#include "panio_heap.h"

#ifndef WAKE
#define WAKE PANIO_WAKE_POWER_ON
#endif

enum { RUN_MS = 3000 };

static void print_bytes(const char *name, const mock_capture_t *capture) {
  if (capture->len == 0) return;
  printf("%s ", name);
  for (uint16_t i = 0; i < capture->len; i++) printf("%02x", capture->bytes[i]);
  printf("\n");
}

static void print_sleep(void) {
  if (!mock.reset) return;
  const char *level = mock.sleep.wake_level == PANIO_WAKE_LEVEL_LOW ? "low" : "high";
  printf("sleep %u %u %s\n", (unsigned)mock.sleep.timer_ms, mock.sleep.wake_pin, level);
}

static void print_steppers(void) {
#if defined(PANIO_USE_STEPPER) && PANIO_USE_STEPPER
  for (uint8_t i = 0; i < PANIO_STEPPER_MAX_SLOTS; i++) {
    const mock_stepper_t *axis = &mock.steppers[i];
    if (!axis->configured) continue;
    printf("stepper pins %u %u %u inverted %d %d enabled %d at %d\n", axis->step, axis->dir,
           axis->enable, axis->invert_dir, axis->invert_enable, axis->enabled,
           (int)axis->position);
  }
#endif
}

static void print_camera(void) {
#if defined(PANIO_USE_CAMERA) && PANIO_USE_CAMERA
  const panio_cam_cfg_t *cfg = &mock.camera.cfg;
  printf("camera pins %u %u %u %u %u %u %u %u data", cfg->xclk, cfg->siod, cfg->sioc, cfg->vsync,
         cfg->href, cfg->pclk, cfg->pwdn, cfg->reset);
  for (uint8_t i = 0; i < sizeof cfg->data; i++) printf(" %u", cfg->data[i]);
  printf(" %ux%u format %d quality %u xclk %u psram %d open %d controls", cfg->width, cfg->height,
         (int)cfg->format, cfg->jpeg_quality, (unsigned)cfg->xclk_hz, cfg->use_psram,
         mock.camera.open);
  for (uint8_t i = 0; i < 6; i++) printf(" %d", (int)mock.camera.controls[i]);
  printf("\n");
#endif
}

static void print_card(void) {
#if defined(PANIO_USE_SD) && PANIO_USE_SD
  const panio_sd_cfg_t *cfg = &mock.sd.cfg;
  if (cfg->sdmmc) printf("sdmmc %u %u %u", cfg->cmd, cfg->clk, cfg->d0);
  else printf("sd spi%u %u %u %u %u", cfg->bus, cfg->sck, cfg->mosi, cfg->miso, cfg->cs);
  printf(" %u Hz\n", (unsigned)cfg->freq_hz);
  for (uint8_t i = 0; i < MOCK_SD_FILES; i++) {
    const mock_sd_file_t *file = &mock.sd.files[i];
    if (*file->path == '\0') continue;
    if (file->is_dir) printf("folder %s\n", file->path);
    else print_bytes(file->path, &file->data);
  }
#endif
}

int main(void) {
  static jmp_buf reset;
  mock_reset(0);
  mock.wake_reason = WAKE;
#ifdef FRAME
  static const uint8_t frame[] = {FRAME};
  mock.camera.frame = frame;
  mock.camera.frame_len = sizeof frame;
#endif
  mock.reset_jmp = &reset;
  if (setjmp(reset) == 0) {
    panio_app_init();
#ifdef SD_RESULT
    while (mock.sd.operations == 0) mock_run_for(panio_app_rt0(), 1);
    mock.sd.result = SD_RESULT;
#endif
    mock_run_for(panio_app_rt0(), RUN_MS);
  }
#ifdef SHOW_HEAP
  CHECK(panio_heap_used() < panio_heap_peak());
  printf("heap %zu\n", panio_heap_used());
#endif
  print_sleep();
  print_steppers();
  print_camera();
  print_card();
  print_bytes("spi", &mock.spi_tx);
  print_bytes("i2c", &mock.i2c_tx);
  printf("%.*s", mock.log.len, (const char *)mock.log.bytes);
  return 0;
}
