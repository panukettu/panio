import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const DRIVER = "runtime/sd/panio_sd_spi.c";
const FLAGS = ["-std=c11", "-Os", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-Iruntime/sd"];
const dir = await mkdtemp(join(tmpdir(), "panio-sd-"));

afterAll(async () => rm(dir, { recursive: true }));

function run(cmd: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { cwd: ROOT, timeout: 10_000 });
  expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
  return stdout.toString();
}

test("SDHC and SDSC SPI transactions, shared bus release and faults under ASan and UBSan", () => {
  const binary = join(dir, "sd_spi_host");
  run([
    "cc",
    ...FLAGS,
    "-fsanitize=address,undefined",
    "-fno-sanitize-recover=all",
    DRIVER,
    "test/runtime/sd_spi_host.c",
    "-o",
    binary,
  ]);
  expect(run([binary])).toBe("PASS sd_spi\n");
}, 30_000);

test("the -Os block driver has code and zero bytes of writable globals", () => {
  const object = join(dir, "sd_spi.o");
  run(["cc", ...FLAGS, "-fno-common", "-c", DRIVER, "-o", object]);
  const report = run(["size", object]).trim();
  console.log(report);
  const [header = "", sizes = ""] = report.split("\n");
  const [text, data, bss] = sizes.trim().split(/\s+/).map(Number);
  expect(text).toBeGreaterThan(0);
  expect(data).toBe(0);
  // Mach-O includes zero-fill sections in __DATA.
  if (header.includes("__DATA")) return;
  expect(header).toMatch(/text\s+data\s+bss/);
  expect(bss).toBe(0);
});
