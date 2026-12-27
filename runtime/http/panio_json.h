#ifndef PANIO_JSON_H
#define PANIO_JSON_H

#include <stdbool.h>
#include <stdint.h>

#if defined(PANIO_USE_HTTP) && PANIO_USE_HTTP

typedef struct {
  char *buf;
  uint16_t cap, len;
  bool overflow;
} panio_json_writer_t;

void panio_json_writer_init(panio_json_writer_t *w, char *buf, uint16_t cap);
void panio_json_write_object_begin(panio_json_writer_t *w);
void panio_json_write_object_end(panio_json_writer_t *w);
void panio_json_write_array_begin(panio_json_writer_t *w);
void panio_json_write_array_end(panio_json_writer_t *w);
void panio_json_write_key(panio_json_writer_t *w, const char *key);
void panio_json_write_string(panio_json_writer_t *w, const char *str);
void panio_json_write_string_n(panio_json_writer_t *w, const char *str, uint16_t len);
void panio_json_write_i32(panio_json_writer_t *w, int32_t n);
void panio_json_write_u32(panio_json_writer_t *w, uint32_t n);
void panio_json_write_i64(panio_json_writer_t *w, int64_t n);
void panio_json_write_f32(panio_json_writer_t *w, float n);
void panio_json_write_bool(panio_json_writer_t *w, bool b);
void panio_json_write_null(panio_json_writer_t *w);

typedef enum {
  PANIO_JSON_OK,
  PANIO_JSON_INVALID_JSON,
  PANIO_JSON_TYPE_MISMATCH,
  PANIO_JSON_MISSING_FIELD,
  PANIO_JSON_BUFFER_OVERFLOW
} panio_json_err_t;

typedef struct {
  const char *src;
  uint16_t len, pos;
  panio_json_err_t err;
  uint16_t string_len;
} panio_json_scanner_t;

/* Initialize with .src and .len. Loop over next() after begin(), then consume end().
 * The first error sticks. finish() checks for trailing input and required fields. */
bool panio_json_object_begin(panio_json_scanner_t *s);
bool panio_json_object_next(panio_json_scanner_t *s);
bool panio_json_object_end(panio_json_scanner_t *s);
bool panio_json_array_begin(panio_json_scanner_t *s);
bool panio_json_array_next(panio_json_scanner_t *s);
bool panio_json_array_end(panio_json_scanner_t *s);
bool panio_json_key(panio_json_scanner_t *s, char *out, uint16_t cap);
/* A truncated key is still fully validated. Skip its value instead of matching the prefix. */
bool panio_json_key_fit(panio_json_scanner_t *s, char *out, uint16_t cap, bool *truncated);
bool panio_json_string(panio_json_scanner_t *s, char *out, uint16_t cap);
bool panio_json_i32(panio_json_scanner_t *s, int32_t *out);
bool panio_json_u32(panio_json_scanner_t *s, uint32_t *out);
bool panio_json_i64(panio_json_scanner_t *s, int64_t *out);
bool panio_json_f32(panio_json_scanner_t *s, float *out);
bool panio_json_bool(panio_json_scanner_t *s, bool *out);
bool panio_json_null(panio_json_scanner_t *s);
bool panio_json_skip_value(panio_json_scanner_t *s);
panio_json_err_t panio_json_finish(panio_json_scanner_t *s, bool fields_present);
#endif
#endif
