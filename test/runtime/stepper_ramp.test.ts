import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const ENGINE = "runtime/motion/panio_stepper_ramp.c";
const FLAGS = ["-std=c11", "-Os", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-Iruntime/motion"];
const dir = await mkdtemp(join(tmpdir(), "panio-stepper-"));

afterAll(async () => rm(dir, { recursive: true }));

function run(cmd: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { cwd: ROOT, timeout: 10_000 });
  expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
  return stdout.toString();
}

test("stepper pulse count, timing and stops under ASan and UBSan", () => {
  const binary = join(dir, "stepper_ramp_host");
  run([
    "cc",
    ...FLAGS,
    "-fsanitize=address,undefined",
    "-fno-sanitize-recover=all",
    ENGINE,
    "test/runtime/stepper_ramp_host.c",
    "-o",
    binary,
  ]);
  expect(run([binary])).toBe("PASS stepper_ramp\n");
}, 30_000);

function armCompiler() {
  const installed = Bun.which("arm-none-eabi-gcc");
  if (installed) return installed;
  const cache = process.env["PANIO_CACHE_DIR"] ?? join(homedir(), ".panio", "cache");
  const toolchains = join(cache, "toolchains");
  if (!existsSync(toolchains)) return null;
  const glob = new Bun.Glob(join(toolchains, "arm-none-eabi-gcc-*/bin/arm-none-eabi-gcc"));
  for (const compiler of glob.scanSync()) return compiler;
  return null;
}

function checkObject(arm: string | null) {
  const compiler = arm ?? "cc";
  const prefix = arm ? join(dirname(arm), "arm-none-eabi-") : "";
  const flags = arm ? ["-mcpu=cortex-m0plus", "-mthumb"] : [];
  const object = join(dir, arm ? "cortex-m0plus.o" : "host.o");
  run([compiler, ...FLAGS, ...flags, "-fno-common", "-c", ENGINE, "-o", object]);
  const report = run([prefix + "size", object]).trim();
  console.log(report);
  const [header = "", sizes = ""] = report.split("\n");
  const [text, data, bss] = sizes.trim().split(/\s+/).map(Number);
  expect(text).toBeGreaterThan(0);
  expect(data).toBe(0);
  // Mach-O counts zero-fill sections in __DATA.
  if (!header.includes("__DATA")) {
    expect(header).toMatch(/text\s+data\s+bss/);
    expect(bss).toBe(0);
  }
  const symbols = run([prefix + "nm", object]);
  expect(symbols).not.toMatch(/__(?:aeabi_[df]|aeabi_\w+2[fd]|\w+(?:df|sf)\d)/);
  expect(symbols).not.toMatch(/\bU\s+_?(?:malloc|calloc|realloc|free)\b/);
}

test("host -Os object has no writable globals, heap or soft-float helpers", () => {
  checkObject(null);
});

const arm = armCompiler();
test.skipIf(!arm)("Cortex-M0+ -Os object has no writable globals, heap or soft-float helpers", () =>
  checkObject(arm),
);
