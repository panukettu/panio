#include "panio_jpeg.h"
#include <string.h>

typedef struct {
  const uint8_t *next;
  size_t left;
} stream_t;

typedef struct {
  uint8_t id, q, dc, ac;
  int16_t predictor;
} component_t;

typedef struct {
  stream_t stream;
  const uint8_t *quant[4], *huff[2][2];
  component_t component[3];
  uint8_t order[3], count, h, v, bits, byte;
  uint16_t width, height, restart;
  int32_t block[64];
  uint8_t samples[6][64];
} decoder_t;

typedef struct {
  const panio_jpeg_target_t *dst;
  panio_jpeg_opts_t opts;
  int32_t x, y;
} sink_t;

static const uint8_t *take(stream_t *s, size_t size) {
  if (size > s->left) return NULL;
  const uint8_t *p = s->next;
  s->next += size;
  s->left -= size;
  return p;
}

static uint16_t be16(const uint8_t *p) {
  return ((uint16_t)p[0] << 8) | p[1];
}

static int marker(stream_t *s) {
  const uint8_t *p = take(s, 1);
  if (!p || *p != 0xff) return -1;
  do {
    p = take(s, 1);
  } while (p && *p == 0xff);
  return p ? (int)*p : -1;
}

static bool frame(decoder_t *d, stream_t s) {
  const uint8_t *p = take(&s, 6);
  if (d->count || !p || p[0] != 8 || (p[5] != 1 && p[5] != 3)) return false;
  d->height = be16(p + 1);
  d->width = be16(p + 3);
  d->count = p[5];
  if (!d->width || !d->height || s.left != d->count * 3u) return false;
  for (uint8_t i = 0; i < d->count; i++) {
    p = take(&s, 3);
    if (p[2] > 3 || (i && p[1] != 0x11)) return false;
    for (uint8_t j = 0; j < i; j++) {
      if (p[0] == d->component[j].id) return false;
    }
    d->component[i].id = p[0];
    d->component[i].q = p[2];
    if (!i) {
      d->h = p[1] >> 4;
      d->v = p[1] & 15;
    }
  }
  uint8_t limit = d->count == 1 ? 4 : 2;
  if (d->h < 1 || d->h > limit || d->v < 1 || d->v > limit) return false;
  if (d->count == 1) d->h = d->v = 1;
  return true;
}

static bool quant_tables(decoder_t *d, stream_t s) {
  do {
    const uint8_t *p = take(&s, 65);
    if (!p || p[0] > 3 || memchr(p + 1, 0, 64)) return false;
    d->quant[*p] = p + 1;
  } while (s.left);
  return true;
}

static bool valid_symbol(uint8_t kind, uint8_t symbol) {
  if (!kind) return symbol <= 11;
  uint8_t bits = symbol & 15;
  return symbol == 0 || symbol == 0xf0 || (bits >= 1 && bits <= 10);
}

static bool huffman_tables(decoder_t *d, stream_t s) {
  do {
    const uint8_t *p = take(&s, 17);
    if (!p || (*p & 0xee)) return false;
    uint8_t kind = *p >> 4;
    uint32_t space = 1;
    unsigned count = 0;
    for (uint8_t i = 1; i <= 16; i++) {
      space *= 2;
      if (p[i] >= space) return false; /* All-ones code reserved for padding. */
      space -= p[i];
      count += p[i];
    }
    if (!count || count > 256 || !take(&s, count)) return false;
    for (unsigned i = 0; i < count; i++) {
      if (!valid_symbol(kind, p[17 + i])) return false;
    }
    d->huff[kind][*p & 1] = p + 1;
  } while (s.left);
  return true;
}

static bool scan_header(decoder_t *d, stream_t s) {
  if (!d->count || s.left != 4u + 2u * d->count || *take(&s, 1) != d->count) return false;
  uint8_t seen = 0;
  for (uint8_t i = 0; i < d->count; i++) {
    const uint8_t *p = take(&s, 2);
    uint8_t index = 0;
    while (index < d->count && d->component[index].id != p[0]) index++;
    if (index == d->count || (seen & (1u << index)) || (p[1] & 0xee)) return false;
    seen |= 1u << index;
    d->order[i] = index;
    component_t *c = &d->component[index];
    c->dc = p[1] >> 4;
    c->ac = p[1] & 1;
    if (!d->quant[c->q] || !d->huff[0][c->dc] || !d->huff[1][c->ac]) return false;
  }
  return s.next[0] == 0 && s.next[1] == 63 && s.next[2] == 0;
}

static bool headers(decoder_t *d) {
  stream_t *s = &d->stream;
  if (marker(s) != 0xd8) return false;
  while (s->left) {
    int code = marker(s);
    const uint8_t *len = take(s, 2);
    if (!len || be16(len) < 2) return false;
    size_t size = be16(len) - 2;
    stream_t segment = {take(s, size), size};
    if (!segment.next) return false;
    switch (code) {
      case 0xc0:
        if (!frame(d, segment)) return false;
        break;
      case 0xdb:
        if (!quant_tables(d, segment)) return false;
        break;
      case 0xc4:
        if (!huffman_tables(d, segment)) return false;
        break;
      case 0xdd:
        if (size != 2) return false;
        d->restart = be16(segment.next);
        break;
      case 0xda: return scan_header(d, segment);
      default:
        if (code != 0xfe && (code < 0xe0 || code > 0xef)) return false;
    }
  }
  return false;
}

static int bit(decoder_t *d) {
  if (!d->bits) {
    const uint8_t *p = take(&d->stream, 1);
    if (!p) return -1;
    d->byte = *p;
    if (*p == 0xff) {
      p = take(&d->stream, 1);
      if (!p || *p) return -1;
    }
    d->bits = 8;
  }
  return (d->byte >> --d->bits) & 1;
}

static int symbol(decoder_t *d, const uint8_t *counts) {
  const uint8_t *values = counts + 16;
  unsigned code = 0;
  for (unsigned i = 0; i < 16; i++) {
    int b = bit(d);
    if (b < 0) return -1;
    code = code * 2 + (unsigned)b;
    if (code < counts[i]) return values[code];
    code -= counts[i];
    values += counts[i];
  }
  return -1;
}

static bool amplitude(decoder_t *d, int bits, int *out) {
  if (bits < 0) return false;
  int value = 0;
  for (int i = 0; i < bits; i++) {
    int b = bit(d);
    if (b < 0) return false;
    value = value * 2 + b;
  }
  int range = 1 << bits;
  *out = value < range / 2 ? value + 1 - range : value;
  return true;
}

static const uint8_t zigzag[64] PANIO_PROGMEM = {
    0,  1,  8,  16, 9,  2,  3,  10, 17, 24, 32, 25, 18, 11, 4,  5,  12, 19, 26, 33, 40, 48,
    41, 34, 27, 20, 13, 6,  7,  14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23,
    30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
};

static bool coefficients(decoder_t *d, component_t *c) {
  const uint8_t *q = d->quant[c->q];
  int value;
  if (!amplitude(d, symbol(d, d->huff[0][c->dc]), &value)) return false;
  int dc = c->predictor + value;
  if (dc < -1024 || dc > 1023) return false;
  c->predictor = (int16_t)dc;
  memset(d->block, 0, sizeof d->block);
  d->block[0] = (int32_t)dc * q[0];
  for (int k = 1; k < 64;) {
    int run = symbol(d, d->huff[1][c->ac]);
    if (run < 0) return false;
    if (!run) break;
    k += run >> 4;
    if (k >= 64 || !amplitude(d, run & 15, &value)) return false;
    d->block[PANIO_READ_U8(&zigzag[k])] = (int32_t)value * q[k];
    k++;
  }
  return true;
}

/* Q14 inverse DCT basis. Keep six fractional bits between the two passes. */
static const int16_t basis[8][8] PANIO_PROGMEM = {
    {5793, 8035, 7568, 6811, 5793, 4551, 3135, 1598},
    {5793, 6811, 3135, -1598, -5793, -8035, -7568, -4551},
    {5793, 4551, -3135, -8035, -5793, 1598, 7568, 6811},
    {5793, 1598, -7568, -4551, 5793, 6811, -3135, -8035},
    {5793, -1598, -7568, 4551, 5793, -6811, -3135, 8035},
    {5793, -4551, -3135, 8035, -5793, -1598, 7568, -6811},
    {5793, -6811, 3135, 1598, -5793, 8035, -7568, 4551},
    {5793, -8035, 7568, -6811, 5793, -4551, 3135, -1598},
};

static int32_t transform(const int32_t *p, unsigned stride, unsigned x, unsigned shift) {
  int64_t sum = 0;
  for (unsigned k = 0; k < 8; k++) {
    int16_t factor;
    PANIO_READ_FLASH(&factor, &basis[x][k], sizeof factor);
    sum += (int64_t)p[stride * k] * factor;
  }
  int64_t half = INT64_C(1) << (shift - 1);
  return (int32_t)(sum < 0 ? -((-sum + half) >> shift) : (sum + half) >> shift);
}

static uint8_t clamp(int32_t value) {
  if (value < 0) return 0;
  return value > 255 ? 255 : (uint8_t)value;
}

#ifdef __AVR__
typedef uint8_t sample_step_t;
__attribute__((noinline))
#else
typedef unsigned sample_step_t;
#endif
static void idct(int32_t *block, uint8_t *samples, sample_step_t dx, sample_step_t dy) {
  int32_t row[8];
  for (unsigned i = 0; i < 64; i += 8) {
    memcpy(row, block + i, sizeof row);
    for (sample_step_t x = 0; x < 8; x += dx) block[i + x] = transform(row, 1, x, 8);
  }
  for (sample_step_t y = 0; y < 8; y += dy) {
    for (sample_step_t x = 0; x < 8; x += dx) {
      samples[y * 8 + x] = clamp(128 + transform(block + x, 8, y, 20));
    }
  }
}

static uint16_t channel(uint8_t luma, int32_t chroma) {
  /* Bias before division so negative Q16 chroma rounds like floor(x + 0.5). */
  return clamp(luma + (chroma + 32768 + 256 * 65536L) / 65536 - 256);
}

static uint16_t color(const decoder_t *d, uint8_t luma, unsigned u, unsigned v) {
  unsigned offset = (v / d->v) * 8 + u / d->h;
  int32_t cb = d->count == 1 ? 0 : d->samples[4][offset] - 128;
  int32_t cr = d->count == 1 ? 0 : d->samples[5][offset] - 128;
  uint16_t r = channel(luma, 91881 * cr);
  uint16_t g = channel(luma, -22554 * cb - 46802 * cr);
  uint16_t b = channel(luma, 116130 * cb);
  return (uint16_t)((r >> 3) << 11 | (g >> 2) << 5 | b >> 3);
}

static void mono(const sink_t *s, unsigned x, unsigned y, uint8_t luma) {
  static const uint8_t bayer[16] PANIO_PROGMEM = {0, 8,  2, 10, 12, 4, 14, 6,
                                                  3, 11, 1, 9,  15, 7, 13, 5};
  uint8_t threshold = s->opts.mono_threshold;
  if (s->opts.dither == PANIO_JPEG_MONO_BAYER4) {
    threshold = 16 * PANIO_READ_U8(&bayer[(y % 4) * 4 + x % 4]) + 8;
  }
  uint8_t *cell = s->dst->data + (size_t)(y >> 3) * s->dst->width + x;
  uint8_t bit_mask = 1u << (y & 7);
  if (luma >= threshold) *cell |= bit_mask;
  else *cell &= (uint8_t)~bit_mask;
}

static void pixel(const decoder_t *d, const sink_t *s, unsigned u, unsigned v) {
  int32_t x = s->x + (int32_t)(u >> s->opts.scale_shift);
  int32_t y = s->y + (int32_t)(v >> s->opts.scale_shift);
  if (x < 0 || y < 0 || x >= s->dst->width || y >= s->dst->height) return;
  unsigned block = (v >> 3) * d->h + (u >> 3);
  uint8_t luma = d->samples[block][(v & 7) * 8 + (u & 7)];
  if (s->dst->mono1) {
    mono(s, (unsigned)x, (unsigned)y, luma);
  } else {
    uint16_t rgb = color(d, luma, u, v);
    uint8_t *cell = s->dst->data + 2 * ((size_t)y * s->dst->width + x);
    cell[0] = (uint8_t)(rgb >> 8);
    cell[1] = (uint8_t)rgb;
  }
}

static bool mcu(decoder_t *d, sink_t *s, uint32_t left, uint32_t top) {
  unsigned shift = s->opts.scale_shift;
  unsigned step = 1u << shift;
  s->x = s->opts.dst_x + (int32_t)(left >> shift);
  s->y = s->opts.dst_y + (int32_t)(top >> shift);
  bool visible = s->x < s->dst->width && s->y < s->dst->height && s->x + (8 * d->h >> shift) > 0 &&
                 s->y + (8 * d->v >> shift) > 0;
  for (uint8_t i = 0; i < d->count; i++) {
    uint8_t index = d->order[i];
    unsigned blocks = index ? 1 : d->h * d->v;
    sample_step_t dx = index && d->h == 2 && shift ? step / 2 : step;
    sample_step_t dy = index && d->v == 2 && shift ? step / 2 : step;
    for (unsigned k = 0; k < blocks; k++) {
      if (!coefficients(d, &d->component[index])) return false;
      if (visible && (!index || !s->dst->mono1)) {
        idct(d->block, d->samples[index ? 3u + index : k], dx, dy);
      }
    }
  }
  if (!visible) return true;
  for (unsigned v = 0; v < 8u * d->v && top + v < d->height; v += step) {
    for (unsigned u = 0; u < 8u * d->h && left + u < d->width; u += step) {
      pixel(d, s, u, v);
    }
  }
  return true;
}

static bool end_interval(decoder_t *d, int code) {
  unsigned mask = (1u << d->bits) - 1;
  if ((d->byte & mask) != mask || marker(&d->stream) != code) return false;
  d->bits = 0;
  for (uint8_t i = 0; i < d->count; i++) d->component[i].predictor = 0;
  return true;
}

static bool scan(decoder_t *d, sink_t *s) {
  uint16_t remaining = d->restart;
  unsigned rst = 0;
  for (uint32_t y = 0; y < d->height; y += 8u * d->v) {
    for (uint32_t x = 0; x < d->width; x += 8u * d->h) {
      if (d->restart && !remaining) {
        if (!end_interval(d, 0xd0 + (rst & 7))) return false;
        rst++;
        remaining = d->restart;
      }
      if (!mcu(d, s, x, y)) return false;
      if (remaining) remaining--;
    }
  }
  return end_interval(d, 0xd9);
}

panio_err_t panio_jpeg_decode(const uint8_t *jpg, size_t jpg_len, const panio_jpeg_target_t *dst,
                              const panio_jpeg_opts_t *opts, uint16_t *out_w, uint16_t *out_h) {
  if (!jpg || !dst || !dst->data || dst->width <= 0 || dst->height <= 0) return PANIO_ERR_INVALID;
#if SIZE_MAX < UINT32_MAX
  uint32_t rows = dst->mono1 ? ((uint32_t)dst->height + 7) / 8 : 2u * (uint32_t)dst->height;
  if (rows * (uint32_t)dst->width > SIZE_MAX) return PANIO_ERR_INVALID;
#endif
  sink_t sink = {.dst = dst, .opts = {.mono_threshold = 128}};
  if (opts) sink.opts = *opts;
  if (sink.opts.scale_shift > 3 ||
      (sink.opts.dither != PANIO_JPEG_MONO_THRESHOLD && sink.opts.dither != PANIO_JPEG_MONO_BAYER4))
    return PANIO_ERR_INVALID;
  decoder_t decoder = {.stream = {jpg, jpg_len}};
  if (!headers(&decoder) || !scan(&decoder, &sink)) return PANIO_ERR_INVALID;
  unsigned shift = sink.opts.scale_shift;
  if (out_w) *out_w = 1 + ((decoder.width - 1u) >> shift);
  if (out_h) *out_h = 1 + ((decoder.height - 1u) >> shift);
  return PANIO_OK;
}
