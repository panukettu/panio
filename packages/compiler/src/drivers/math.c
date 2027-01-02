/* @snippet panio_us_to_ms */
/* Rounds up; adding first could overflow. */
static uint32_t panio_us_to_ms(uint32_t us) { return us / 1000u + (us % 1000u != 0); }

/* @snippet panio_trunc_i32 */
/* Out-of-range floats saturate; converting them directly is undefined in C. */
static int32_t panio_trunc_i32(float value) {
  if (value != value) return 0;
  if (value <= -2147483648.0f) return INT32_MIN;
  if (value >= 2147483648.0f) return INT32_MAX;
  return (int32_t)value;
}

/* @snippet panio_f32_same */
/* Like Object.is: NaN is the same as NaN, but 0 is not the same as -0. */
static bool panio_f32_same(float a, float b) {
  return a != a ? b != b : memcmp(&a, &b, sizeof a) == 0;
}

/* @snippet panio_is_nan_f32 */
static bool panio_is_nan_f32(float value) { return value != value; }

/* @snippet panio_is_finite_f32 */
static bool panio_is_finite_f32(float value) { return isfinite(value); }

/* @snippet panio_is_integer_f32 */
static bool panio_is_integer_f32(float value) { return isfinite(value) && truncf(value) == value; }

/* @snippet panio_f32_same_i64 */
/* Exact Object.is between f32 and an integer (no integer equals -0, NaN, Infinity or a fraction). */
static bool panio_f32_same_i64(float f, int64_t i) {
  if (!panio_is_integer_f32(f) || panio_f32_same(f, -0.0f)) return false;
  if (f < -9223372036854775808.0f || f >= 9223372036854775808.0f) return false;
  return (int64_t)f == i;
}

/* @snippet panio_is_safe_f32 */
static bool panio_is_safe_f32(float value) {
  return isfinite(value) && fabsf(value) < 9007199254740992.0f && truncf(value) == value;
}

/* @snippet panio_is_safe_i64 */
static bool panio_is_safe_i64(int64_t value) {
  return value >= INT64_C(-9007199254740991) && value <= INT64_C(9007199254740991);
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

/* @snippet panio_div_i64 */
static int64_t panio_div_i64(int64_t a, int64_t b) {
  if (b == 0) return a == 0 ? 0 : a < 0 ? INT64_MIN : INT64_MAX;
  return a == INT64_MIN && b == -1 ? INT64_MAX : a / b;
}

/* @snippet panio_floor_div_i64 */
static int64_t panio_floor_div_i64(int64_t a, int64_t b) {
  int64_t quotient = panio_div_i64(a, b);
  bool inexact = b != 0 && b != -1 && a % b != 0;
  return inexact && (a < 0) != (b < 0) ? quotient - 1 : quotient;
}

/* @snippet panio_mod_i32 */
static int32_t panio_mod_i32(int32_t a, int32_t b) { return b == 0 || b == -1 ? 0 : a % b; }

/* @snippet panio_mod_u32 */
static uint32_t panio_mod_u32(uint32_t a, uint32_t b) { return b == 0 ? 0 : a % b; }

/* @snippet panio_mod_i64 */
static int64_t panio_mod_i64(int64_t a, int64_t b) { return b == 0 || b == -1 ? 0 : a % b; }

/* @snippet panio_abs_i32 */
static int32_t panio_abs_i32(int32_t value) {
  if (value == INT32_MIN) return INT32_MAX;
  return value < 0 ? -value : value;
}

/* @snippet panio_abs_i33 */
static uint32_t panio_abs_i33(int64_t value) {
  return value < 0 ? 0u - (uint32_t)value : (uint32_t)value;
}

/* @snippet panio_mod_i33 */
static int64_t panio_mod_i33(int64_t a, int64_t b) {
  uint32_t rest = panio_mod_u32(panio_abs_i33(a), panio_abs_i33(b));
  return a < 0 ? -(int64_t)rest : rest;
}

/* @snippet panio_div_i33 */
/* Both magnitudes fit 32 bits; on AVR, a 64-bit division would add 1 KB. */
static int64_t panio_div_i33(int64_t a, int64_t b) {
  uint32_t quotient = panio_div_u32(panio_abs_i33(a), panio_abs_i33(b));
  return (a < 0) != (b < 0) ? -(int64_t)quotient : quotient;
}

/* @snippet panio_floor_div_i33 */
static int64_t panio_floor_div_i33(int64_t a, int64_t b) {
  uint32_t dividend = panio_abs_i33(a);
  uint32_t divisor = panio_abs_i33(b);
  uint32_t quotient = panio_div_u32(dividend, divisor);
  if ((a < 0) == (b < 0)) return quotient;
  return -(int64_t)quotient - (panio_mod_u32(dividend, divisor) != 0 ? 1 : 0);
}

/* @snippet panio_abs_i64 */
static int64_t panio_abs_i64(int64_t value) {
  if (value == INT64_MIN) return INT64_MAX;
  return value < 0 ? -value : value;
}

/* @snippet panio_abs_f32 */
static float panio_abs_f32(float value) {
  if (value == 0.0f) return 0.0f;
  return value < 0.0f ? -value : value;
}

/* @snippet panio_min_i32 */
static int32_t panio_min_i32(int32_t a, int32_t b) { return a < b ? a : b; }

/* @snippet panio_max_i32 */
static int32_t panio_max_i32(int32_t a, int32_t b) { return a > b ? a : b; }

/* @snippet panio_min_u32 */
static uint32_t panio_min_u32(uint32_t a, uint32_t b) { return a < b ? a : b; }

/* @snippet panio_max_u32 */
static uint32_t panio_max_u32(uint32_t a, uint32_t b) { return a > b ? a : b; }

/* @snippet panio_min_mixed */
static int32_t panio_min_mixed(uint32_t a, int32_t b) {
  return b < 0 || (uint32_t)b < a ? b : (int32_t)a;
}

/* @snippet panio_max_mixed */
static uint32_t panio_max_mixed(uint32_t a, int32_t b) {
  return b < 0 || (uint32_t)b < a ? a : (uint32_t)b;
}

/* @snippet panio_min_i64 */
static int64_t panio_min_i64(int64_t a, int64_t b) { return a < b ? a : b; }

/* @snippet panio_max_i64 */
static int64_t panio_max_i64(int64_t a, int64_t b) { return a > b ? a : b; }

/* @snippet panio_bool_f32 */
/* NaN is false, like zero. */
static bool panio_bool_f32(float value) { return value != 0.0f && value == value; }

/* @snippet panio_min_f32 */
static float panio_min_f32(float a, float b) {
  if (a != a) return a;
  if (b != b) return b;
  if (a == 0.0f && b == 0.0f) {
    uint32_t bits;
    memcpy(&bits, &b, sizeof bits);
    return (bits & UINT32_C(0x80000000)) != 0 ? b : a;
  }
  return b < a ? b : a;
}

/* @snippet panio_max_f32 */
static float panio_max_f32(float a, float b) {
  if (a != a) return a;
  if (b != b) return b;
  if (a == 0.0f && b == 0.0f) {
    uint32_t bits;
    memcpy(&bits, &a, sizeof bits);
    return (bits & UINT32_C(0x80000000)) != 0 ? b : a;
  }
  return b > a ? b : a;
}

/* @snippet panio_clamp_i32 */
static int32_t panio_clamp_i32(int32_t value, int32_t min, int32_t max) {
  return value < min ? min : value > max ? max : value;
}

/* @snippet panio_clamp_i64 */
static int64_t panio_clamp_i64(int64_t value, int64_t min, int64_t max) {
  return value < min ? min : value > max ? max : value;
}

/* @snippet panio_clamp_u32 */
static uint32_t panio_clamp_u32(uint32_t value, uint32_t min, uint32_t max) {
  return value < min ? min : value > max ? max : value;
}

/* @snippet panio_clamp_f32 */
/* The result is NaN if any argument is. */
static float panio_clamp_f32(float value, float min, float max) {
  if (min != min) return min;
  if (max != max) return max;
  if (value < min) return min;
  return value > max ? max : value;
}

/* @snippet panio_map_range */
static float panio_map_range(float value, float in_min, float in_max, float out_min,
                             float out_max) {
  if (in_max == in_min) return out_min;
  return out_min + (value - in_min) * (out_max - out_min) / (in_max - in_min);
}

/* @snippet panio_sign_i32 */
static int32_t panio_sign_i32(int32_t value) { return (value > 0) - (value < 0); }

/* @snippet panio_sign_u32 */
static int32_t panio_sign_u32(uint32_t value) { return value != 0; }

/* @snippet panio_sign_i64 */
static int32_t panio_sign_i64(int64_t value) { return (value > 0) - (value < 0); }

/* @snippet panio_sign_f32 */
/* Keeps NaN and both zeros. */
static float panio_sign_f32(float value) {
  if (value > 0.0f) return 1.0f;
  return value < 0.0f ? -1.0f : value;
}

/* @snippet panio_to_u32_f32 */
static uint32_t panio_to_u32_f32(float value) {
  if (!isfinite(value) || value == 0.0f) return 0u;
  float mod = fmodf(truncf(value), 4294967296.0f);
  return mod < 0.0f ? 0u - (uint32_t)(-mod) : (uint32_t)mod;
}

/* @snippet panio_imul */
static int32_t panio_imul(int32_t a, int32_t b) {
  return (int32_t)((uint32_t)a * (uint32_t)b);
}

/* @snippet panio_clz32 */
static int32_t panio_clz32(uint32_t value) {
  if (value == 0) return 32;
  int32_t count = 0;
  if ((value & UINT32_C(0xFFFF0000)) == 0) { count += 16; value <<= 16; }
  if ((value & UINT32_C(0xFF000000)) == 0) { count += 8; value <<= 8; }
  if ((value & UINT32_C(0xF0000000)) == 0) { count += 4; value <<= 4; }
  if ((value & UINT32_C(0xC0000000)) == 0) { count += 2; value <<= 2; }
  if ((value & UINT32_C(0x80000000)) == 0) count += 1;
  return count;
}

/* @snippet panio_log2_f32 */
static float panio_log2_f32(float value) {
#ifdef __AVR__
  if (!(value > 0.0f) || isinf(value)) return logf(value);
  int exp = 0;
  float mantissa = frexpf(value, &exp) * 2.0f;
  return (float)(exp - 1) + logf(mantissa) * 1.4426950408889634f;
#else
  return log2f(value);
#endif
}

/* @snippet panio_expm1_f32 */
static float panio_expm1_f32(float value) {
#ifdef __AVR__
  if (fabsf(value) < 0.05f) {
    return value * (1.0f + value * (0.5f + value * (0.16666667f + value * 0.041666668f)));
  }
  return expf(value) - 1.0f;
#else
  return expm1f(value);
#endif
}

/* @snippet panio_log1p_f32 */
static float panio_log1p_f32(float value) {
#ifdef __AVR__
  if (fabsf(value) < 0.5f) {
    float sum = 1.0f + value;
    return sum == 1.0f ? value : logf(sum) * (value / (sum - 1.0f));
  }
  return logf(1.0f + value);
#else
  return log1pf(value);
#endif
}

/* @snippet panio_asinh_f32 */
static float panio_asinh_f32(float value) {
#ifdef __AVR__
  if (value != value || isinf(value) || value == 0.0f) return value;
  float ax = fabsf(value);
  float res;
  if (ax >= 4096.0f) {
    res = logf(ax) + 0.69314718f;
  } else {
    float u = ax + ax * ax / (1.0f + sqrtf(1.0f + ax * ax));
    float sum = 1.0f + u;
    res = sum == 1.0f ? u : u < 0.5f ? logf(sum) * (u / (sum - 1.0f)) : logf(sum);
  }
  return value < 0.0f ? -res : res;
#else
  return asinhf(value);
#endif
}

/* @snippet panio_acosh_f32 */
static float panio_acosh_f32(float value) {
#ifdef __AVR__
  if (value != value) return value;
  if (value < 1.0f) return NAN;
  if (isinf(value)) return INFINITY;
  if (value >= 4096.0f) return logf(value) + 0.69314718f;
  float t = value - 1.0f;
  float u = t + sqrtf(2.0f * t + t * t);
  float sum = 1.0f + u;
  return sum == 1.0f ? u : u < 0.5f ? logf(sum) * (u / (sum - 1.0f)) : logf(sum);
#else
  return acoshf(value);
#endif
}

/* @snippet panio_atanh_f32 */
static float panio_atanh_f32(float value) {
#ifdef __AVR__
  if (value != value || value == 0.0f) return value;
  float ax = fabsf(value);
  if (ax > 1.0f) return NAN;
  if (ax == 1.0f) return value < 0.0f ? -INFINITY : INFINITY;
  float u = 2.0f * ax / (1.0f - ax);
  float sum = 1.0f + u;
  float res = 0.5f * (sum == 1.0f ? u : u < 0.5f ? logf(sum) * (u / (sum - 1.0f)) : logf(sum));
  return value < 0.0f ? -res : res;
#else
  return atanhf(value);
#endif
}

/* @snippet panio_random */
/* A xorshift generator for each core, seeded when it is first used. */
static float panio_random(void) {
  static uint32_t states[PANIO_CORES];
#if PANIO_CORES > 1
  uint8_t core = panio_hal_core_id();
#else
  uint8_t core = 0;
#endif
  uint32_t next = states[core];
  if (next == 0) next = (panio_hal_now_us() + core) * 2654435769u | 1u;
  next ^= next << 13;
  next ^= next >> 17;
  next ^= next << 5;
  states[core] = next;
  return (float)(next >> 8) * (1.0f / 16777216.0f);
}

/* @snippet panio_index_i64 */
/* No array has UINT16_MAX elements. */
static uint16_t panio_index_i64(int64_t index) {
  return index < 0 || index > UINT16_MAX ? UINT16_MAX : (uint16_t)index;
}

/* @snippet panio_at */
/* Negative indices count from the end; no array has UINT16_MAX elements. */
static uint16_t panio_at(int32_t index, uint16_t length) {
  if (index >= 0) return index < length ? (uint16_t)index : UINT16_MAX;
  return index >= -(int32_t)length ? (uint16_t)(index + length) : UINT16_MAX;
}

/* @snippet panio_start_index */
static uint16_t panio_start_index(int32_t from, uint16_t length) {
  if (from >= 0) return from > length ? length : (uint16_t)from;
  uint32_t back = 0 - (uint32_t)from;
  return back > length ? 0 : (uint16_t)(length - back);
}

/* @snippet panio_last_index */
static uint16_t panio_last_index(int32_t from, uint16_t length) {
  if (from >= 0) return from >= length ? length : (uint16_t)(from + 1);
  uint32_t back = 0 - (uint32_t)from;
  return back > length ? 0 : (uint16_t)(length - back + 1);
}

/* @snippet panio_same_f32 */
static bool panio_same_f32(float a, float b) { return a == b || (a != a && b != b); }

/* @snippet panio_rgb565 */
static uint16_t panio_rgb565(uint8_t r, uint8_t g, uint8_t b) {
  return (uint16_t)((uint16_t)(r & 0xF8) << 8 | (uint16_t)(g & 0xFC) << 3 | b >> 3);
}
