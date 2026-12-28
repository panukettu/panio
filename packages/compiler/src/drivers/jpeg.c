/* @snippet panio_canvas_jpeg */
/* The options as the program gives them, which can be out of range. */
typedef struct {
  int32_t x;
  int32_t y;
  int32_t scale_shift;
  int32_t mono_threshold;
  uint8_t dither;
} panio_jpeg_place_t;

static bool panio_canvas_jpeg(const panio_canvas_t *canvas, const uint8_t *jpeg, uint16_t len,
                              panio_jpeg_place_t place, uint16_t *width, uint16_t *height) {
  if (place.x != (int16_t)place.x || place.y != (int16_t)place.y || place.scale_shift < 0 ||
      place.scale_shift > 3 || place.mono_threshold != (uint8_t)place.mono_threshold) {
    return false;
  }
  panio_jpeg_target_t target = {canvas->data, canvas->width, canvas->height, canvas->mono1};
  panio_jpeg_opts_t opts = {
      .dst_x = (int16_t)place.x,
      .dst_y = (int16_t)place.y,
      .scale_shift = (uint8_t)place.scale_shift,
      .mono_threshold = (uint8_t)place.mono_threshold,
      .dither =
          place.dither == PANIO_SYM_bayer4 ? PANIO_JPEG_MONO_BAYER4 : PANIO_JPEG_MONO_THRESHOLD,
  };
  return panio_jpeg_decode(jpeg, len, &target, &opts, width, height) == PANIO_OK;
}
