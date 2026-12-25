/* @snippet panio_trunc_i32 */
/* Out-of-range floats saturate; converting them directly is undefined in C. */
static int32_t panio_trunc_i32(float value) {
  if (value != value) return 0;
  if (value <= -2147483648.0f) return INT32_MIN;
  if (value >= 2147483648.0f) return INT32_MAX;
  return (int32_t)value;
}

/* @snippet panio_trunc_u32 */
static uint32_t panio_trunc_u32(float value) {
  if (!(value > 0.0f)) return 0;
  return value >= 4294967296.0f ? UINT32_MAX : (uint32_t)value;
}

/* @snippet panio_floor_i32 */
static int32_t panio_floor_i32(float value) {
  int32_t whole = panio_trunc_i32(value);
  return whole > INT32_MIN && (float)whole > value ? whole - 1 : whole;
}

/* @snippet panio_ceil_i32 */
static int32_t panio_ceil_i32(float value) {
  int32_t whole = panio_trunc_i32(value);
  return whole < INT32_MAX && (float)whole < value ? whole + 1 : whole;
}

/* @snippet panio_round_i32 */
/* Halves round up, like Math.round. */
static int32_t panio_round_i32(float value) {
  int32_t whole = panio_floor_i32(value);
  return whole < INT32_MAX && value - (float)whole >= 0.5f ? whole + 1 : whole;
}

/* @snippet panio_div_i32 */
static int32_t panio_div_i32(int32_t a, int32_t b) {
  if (b == 0) return a == 0 ? 0 : a < 0 ? INT32_MIN : INT32_MAX;
  return a == INT32_MIN && b == -1 ? INT32_MAX : a / b;
}

/* @snippet panio_floor_div_i32 */
static int32_t panio_floor_div_i32(int32_t a, int32_t b) {
  int32_t quotient = panio_div_i32(a, b);
  bool inexact = b != 0 && b != -1 && a % b != 0;
  return inexact && (a < 0) != (b < 0) ? quotient - 1 : quotient;
}

/* @snippet panio_div_u32 */
static uint32_t panio_div_u32(uint32_t a, uint32_t b) {
  if (b == 0) return a == 0 ? 0 : UINT32_MAX;
  return a / b;
}

/* @snippet panio_mod_i32 */
static int32_t panio_mod_i32(int32_t a, int32_t b) { return b == 0 || b == -1 ? 0 : a % b; }

/* @snippet panio_mod_u32 */
static uint32_t panio_mod_u32(uint32_t a, uint32_t b) { return b == 0 ? 0 : a % b; }

/* @snippet panio_abs_i32 */
static int32_t panio_abs_i32(int32_t value) {
  if (value == INT32_MIN) return INT32_MAX;
  return value < 0 ? -value : value;
}

/* @snippet panio_abs_f32 */
static float panio_abs_f32(float value) { return value < 0.0f ? -value : value; }

/* @snippet panio_min_i32 */
static int32_t panio_min_i32(int32_t a, int32_t b) { return a < b ? a : b; }

/* @snippet panio_max_i32 */
static int32_t panio_max_i32(int32_t a, int32_t b) { return a > b ? a : b; }

/* @snippet panio_min_u32 */
static uint32_t panio_min_u32(uint32_t a, uint32_t b) { return a < b ? a : b; }

/* @snippet panio_max_u32 */
static uint32_t panio_max_u32(uint32_t a, uint32_t b) { return a > b ? a : b; }

/* @snippet panio_min_f32 */
static float panio_min_f32(float a, float b) { return a < b ? a : b; }

/* @snippet panio_max_f32 */
static float panio_max_f32(float a, float b) { return a > b ? a : b; }

/* @snippet panio_clamp_i32 */
static int32_t panio_clamp_i32(int32_t value, int32_t min, int32_t max) {
  return value < min ? min : value > max ? max : value;
}

/* @snippet panio_rgb565 */
static uint16_t panio_rgb565(uint8_t r, uint8_t g, uint8_t b) {
  return (uint16_t)((uint16_t)(r & 0xF8) << 8 | (uint16_t)(g & 0xFC) << 3 | b >> 3);
}
