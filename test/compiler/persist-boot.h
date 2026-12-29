#include "harness.h"
#include <spawn.h>
#include <sys/wait.h>

extern char **environ;

/* A new process resets initialized data as well as BSS. Only storage crosses the reboot. */
static void reboot(char *app, const void *data, size_t bytes, char *expected) {
  const uint8_t *raw = data;
  char image[2 * bytes + 1];
  for (size_t i = 0; i < bytes; i++) snprintf(image + 2 * i, 3, "%02x", raw[i]);
  char *args[] = {app, image, expected, NULL};
  pid_t pid;
  int status;
  CHECK(posix_spawn(&pid, app, NULL, NULL, args, environ) == 0);
  CHECK(waitpid(pid, &status, 0) == pid && status == 0);
}

static void restore(char **args, void *data, size_t bytes) {
  uint8_t *raw = data;
  for (size_t i = 0; i < bytes; i++) CHECK(sscanf(args[1] + 2 * i, "%2hhx", &raw[i]) == 1);
  mock_reset(0);
  panio_app_init();
  mock_run_for(panio_app_rt0(), 1);
  CHECK_LOG(args[2]);
}
