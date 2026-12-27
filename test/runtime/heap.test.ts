import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const FLAGS = [
  "-std=c11",
  "-O1",
  "-g",
  "-fsanitize=address,undefined",
  "-fno-sanitize-recover=all",
  "-Wall",
  "-Wextra",
  "-Wpedantic",
  "-Wcast-align",
  "-Werror",
];
const SOURCES = [
  "runtime/rt/panio_heap.c",
  "runtime/rt/panio_rt.c",
  "test/runtime/mock_hal.c",
  "test/runtime/heap_smoke.c",
];

function run(cmd: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { cwd: ROOT, timeout: 10_000 });
  expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
  return stdout.toString();
}

/** What a caller can do that has another way out than a reset. */
const TRY = `#include "panio_heap.h"
#include "mock_hal.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static _Alignas(max_align_t) uint8_t region[512];

int main(void) {
  mock_reset(0);
  panio_heap_init(region, sizeof region);
  assert(panio_heap_try_alloc(sizeof region) == NULL);
  assert(panio_heap_try_alloc(SIZE_MAX) == NULL);
  uint16_t cap = 0;
  uint8_t *data = panio_heap_try_grow_array(NULL, &cap, 4, 8);
  assert(data != NULL && cap >= 4);
  memset(data, 7, 32);
  uint16_t before = cap;
  assert(panio_heap_try_grow_array(data, &cap, 100, 8) == NULL);
  assert(panio_heap_try_grow_array(data, &cap, UINT16_MAX, SIZE_MAX / 2) == NULL);
  assert(cap == before && data[31] == 7 && panio_heap_rc(data) == 1);
  data = panio_heap_try_grow_array(data, &cap, 20, 8);
  assert(data != NULL && cap >= 20 && data[31] == 7);
  panio_heap_free(data);
  assert(panio_heap_used() == 0 && !mock.reset && mock.log.len == 0);
  puts("PASS try");
}
`;

test("a heap without room refuses to grow and keeps what it has", async () => {
  const dir = await mkdtemp(join(tmpdir(), "panio-heap-try-"));
  try {
    const [source, binary] = [join(dir, "try.c"), join(dir, "try")];
    await Bun.write(source, TRY);
    const includes = ["include", "rt"].map((name) => `-Iruntime/${name}`);
    const sources = [...SOURCES.slice(0, 3), source];
    run(["cc", ...FLAGS, ...includes, "-Itest/runtime", ...sources, "-o", binary]);
    expect(run([binary])).toBe("PASS try\n");
  } finally {
    await rm(dir, { recursive: true });
  }
}, 30_000);

test("heap allocations, growth, reference counts and faults under ASan and UBSan", async () => {
  const dir = await mkdtemp(join(tmpdir(), "panio-heap-"));
  try {
    const binary = join(dir, "heap");
    run(["cc", ...FLAGS, "-Iruntime/include", "-Iruntime/rt", ...SOURCES, "-o", binary]);
    expect(run([binary])).toBe("PASS heap\n");
  } finally {
    await rm(dir, { recursive: true });
  }
}, 30_000);
