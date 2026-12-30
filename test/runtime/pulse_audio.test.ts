import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { doctor } from "#builder";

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

/** Prints one digit per check over the UART: 1 for a pass. */
const AVR_CHECKS = `#include <avr/io.h>
#include "panio_pdm_cic.h"
#include "panio_pulse_proto.h"

static void print(char c) {
  while (!(UCSR0A & _BV(UDRE0))) {}
  UDR0 = (uint8_t)c;
}

static bool pdm_steps(uint8_t byte, int16_t first, int16_t settled) {
  panio_pdm_cic_t cic;
  uint8_t pdm[32];
  int16_t pcm[4];
  for (uint8_t i = 0; i < sizeof pdm; i++) pdm[i] = byte;
  panio_pdm_cic_init(&cic, false, false);
  return panio_pdm_cic_process(&cic, pdm, sizeof pdm, pcm, 4) == 4 && pcm[0] == first &&
         pcm[3] == settled;
}

static bool nec_round_trips(void) {
  panio_pulse_t p[PANIO_IR_NEC_PULSES];
  panio_ir_nec_t key;
  size_t count = panio_ir_nec_encode(0xBEEF, 0x42, true, p, PANIO_IR_NEC_PULSES);
  return p[63] == PANIO_PULSE(0, 562) && p[65] == PANIO_PULSE(0, 1687) &&
         panio_ir_nec_decode(p, count, 1000000, &key) && key.address == 0xBEEF &&
         key.command == 0x42;
}

/* Payload 0xF01 at 10 ticks per bit. */
static bool gcr_reads_a_period(void) {
  static const uint8_t bits[] = {2, 1, 1, 1, 1, 1, 3, 1, 1, 2, 1, 1, 1, 2, 1, 100};
  panio_pulse_t p[sizeof bits];
  uint32_t period;
  for (uint8_t i = 0; i < sizeof bits; i++) p[i] = PANIO_PULSE(i % 2, bits[i] * 10);
  return panio_dshot_decode_gcr(p, sizeof bits, 7500000, 600000, NULL, &period) &&
         period == 32896 && !panio_dshot_decode_gcr(p, 1, 7500000, 600000, NULL, &period);
}

static bool ds18b20_reads_below_zero(void) {
  uint8_t s[9] = {0x5E, 0xFF, 0x4B, 0x46, 0x7F, 0xFF, 0x0C, 0x10, 0};
  int32_t millicelsius;
  s[8] = panio_onewire_crc8(s, 8);
  return panio_ds18b20_parse_scratchpad(s, &millicelsius) && millicelsius == -10125;
}

int main(void) {
  UCSR0B = _BV(TXEN0);
  print('0' + pdm_steps(0xFF, 5720, INT16_MAX));
  print('0' + pdm_steps(0x00, -5720, INT16_MIN));
  print('0' + nec_round_trips());
  print('0' + gcr_reads_a_period());
  print('0' + ds18b20_reads_below_zero());
  print('\\n');
  for (;;) {}
}
`;

const { toolchains } = await doctor({ boards: ["arduino-nano", "picow"] });
const [avr, arm] = toolchains.map(({ installed }) => installed?.root);
const AVR_GCC = [join(avr ?? "", "bin/avr-gcc"), "-mmcu=atmega328p", ...STRICT, "-Os"];
const ARM_GCC = [join(arm ?? "", "bin/arm-none-eabi-gcc"), "-mcpu=cortex-m0plus", "-mthumb"];
const qemu = Bun.which("qemu-system-avr");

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

function compileBoth(gcc: string[]) {
  for (const source of [CIC, PULSE]) {
    run([...gcc, "-c", source, "-o", join(outDir, "cross.o")]);
  }
}

/** The firmware never exits, so this stops the emulator after the first line. */
async function firstUartLine(emulator: string, elf: string): Promise<string> {
  const machine = ["-machine", "uno", "-bios", elf, "-display", "none", "-monitor", "none"];
  await using child = Bun.spawn([emulator, ...machine, "-serial", "stdio"], { timeout: 20_000 });
  const decoder = new TextDecoder();
  let output = "";
  for await (const chunk of child.stdout) {
    output += decoder.decode(chunk, { stream: true });
    if (output.includes("\n")) break;
  }
  child.kill("SIGKILL");
  return output.trim();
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
  expect(pulse.text).toBeWithin(1, 4608);
}, 30_000);

test.skipIf(!avr)(
  "ATmega328P compiles both modules without warnings",
  () => {
    compileBoth(AVR_GCC);
  },
  30_000,
);

test.skipIf(!arm)(
  "Cortex-M0+ compiles both modules without warnings",
  () => {
    compileBoth([...ARM_GCC, ...STRICT, "-Os"]);
  },
  30_000,
);

test.skipIf(!avr || !qemu)(
  "both modules compute the same with the 16-bit int of AVR",
  async () => {
    const source = join(outDir, "avr.c");
    const elf = join(outDir, "avr.elf");
    await Bun.write(source, AVR_CHECKS);
    run([...AVR_GCC, ...INCLUDES, CIC, PULSE, source, "-o", elf]);
    expect(await firstUartLine(qemu ?? "", elf)).toBe("11111");
  },
  60_000,
);
