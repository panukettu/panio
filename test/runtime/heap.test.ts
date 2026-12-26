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
