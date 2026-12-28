/* Replies, feeds and captures for the harnesses of stash-devices.test.ts. */
#ifndef PANIO_TEST_STASH_H
#define PANIO_TEST_STASH_H

#include "harness.h"

#define REPLY(...)                                      \
  do {                                                  \
    const uint8_t bytes[] = {__VA_ARGS__};              \
    memcpy(mock.i2c_reply, bytes, sizeof bytes);        \
  } while (0)

/* Compares everything written to `into` since the last call. */
#define CHECK_SENT(into, ...)                                                      \
  do {                                                                             \
    const uint8_t bytes[] = {__VA_ARGS__};                                         \
    CHECK((into).len == sizeof bytes && !memcmp((into).bytes, bytes, sizeof bytes)); \
    (into).len = 0;                                                                \
  } while (0)

static inline void run_until(uint32_t at_ms) {
  mock_run_for(panio_app_rt0(), at_ms - mock.now_ms);
}

#endif
