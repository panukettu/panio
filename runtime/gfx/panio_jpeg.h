#ifndef PANIO_JPEG_H
#define PANIO_JPEG_H

#include "panio_hal.h"

typedef enum { PANIO_JPEG_MONO_THRESHOLD = 0, PANIO_JPEG_MONO_BAYER4 = 1 } panio_jpeg_dither_t;

typedef struct {
  uint8_t *data;
  int16_t width;
  int16_t height;
  bool mono1;
} panio_jpeg_target_t;

typedef struct {
  int16_t dst_x;
  int16_t dst_y;
  uint8_t scale_shift;
  uint8_t mono_threshold;
  panio_jpeg_dither_t dither;
} panio_jpeg_opts_t;

/* NULL opts selects (0,0), full size and threshold 128. Optional dimensions report
 * the scaled image before clipping. Late errors may leave earlier MCUs drawn. */
panio_err_t panio_jpeg_decode(const uint8_t *jpg, size_t jpg_len, const panio_jpeg_target_t *dst,
                              const panio_jpeg_opts_t *opts, uint16_t *out_w, uint16_t *out_h);

#endif
