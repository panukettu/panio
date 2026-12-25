#ifndef PANIO_TEST_HARNESS_H
#define PANIO_TEST_HARNESS_H

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "mock_hal.h"
#include "panio_gen.h"

#define CHECK(condition)                                                \
  do {                                                                  \
    if (!(condition)) {                                                 \
      printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #condition);       \
      printf("log: %.*s\n", mock.log.len, (const char *)mock.log.bytes); \
      exit(1);                                                          \
    }                                                                   \
  } while (0)

/* Compares everything logged since the last call. */
#define CHECK_LOG(expected) CHECK(log_is(expected))

static inline bool log_is(const char *expected) {
  size_t len = strlen(expected);
  bool same = mock.log.len == len && memcmp(mock.log.bytes, expected, len) == 0;
  if (same) mock.log.len = 0;
  return same;
}

#endif
