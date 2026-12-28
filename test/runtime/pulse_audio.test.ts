import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const STRICT = ["-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror"];
const SANITIZE = ["-O1", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"];
const CIC = "runtime/audio/panio_pdm_cic.c";
const PULSE = "runtime/pulse/panio_pulse_proto.c";
const INCLUDES = ["-Iruntime/audio", "-Iruntime/pulse"];

const WRITABLE = `#include <stdint.h>
static uint8_t scratch[16];
uint8_t *panio_scratch(void) { return scratch; }
`;

interface Footprint {
  text: number;
  writable: number;
}

let outDir: string;

beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), "panio-pulse-audio-"));
});

afterAll(async () => {
  await rm(outDir, { recursive: true });
});

function run(cmd: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { cwd: ROOT, timeout: 60_000 });
  expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
  return stdout.toString();
}

/** Reads the `text data bss` table of binutils or the `__TEXT __DATA` table of macOS. */
function footprint(source: string, name: string): Footprint {
  const object = join(outDir, `${name}.o`);
  run(["cc", ...STRICT, "-Os", "-c", source, "-o", object]);
  const [names = [], values = []] = run(["size", object])
    .split("\n")
    .map((line) => line.trim().split(/\s+/));
  const bytes = (...columns: string[]) =>
    names.reduce((sum, name, i) => sum + (columns.includes(name) ? Number(values[i]) : 0), 0);
  return { text: bytes("text", "__TEXT"), writable: bytes("data", "bss", "__DATA") };
}

test("PDM decimation and pulse protocols under ASan and UBSan", () => {
  const binary = join(outDir, "host");
  const sources = [CIC, PULSE, "test/runtime/pulse_audio_host.c"];
  run(["cc", ...STRICT, ...SANITIZE, ...INCLUDES, ...sources, "-o", binary, "-lm"]);
  const output = run([binary]);
  console.log(output);
  expect(output).toEndWith("PASS pulse_audio\n");
}, 120_000);

test("both modules are small at -Os and have no writable globals", async () => {
  const probe = join(outDir, "probe.c");
  await Bun.write(probe, WRITABLE);
  expect(footprint(probe, "probe").writable).toBeGreaterThanOrEqual(16);

  const cic = footprint(CIC, "cic");
  const pulse = footprint(PULSE, "pulse");
  console.log(`-Os text: panio_pdm_cic ${cic.text} B, panio_pulse_proto ${pulse.text} B`);
  expect([cic.writable, pulse.writable]).toEqual([0, 0]);
  expect(cic.text).toBeWithin(1, 1024);
  expect(pulse.text).toBeWithin(1, 4096);
}, 30_000);
