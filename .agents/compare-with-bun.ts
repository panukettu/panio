/** Runs a Panio program in Bun and as compiled C (with sanitizers, and through avr-gcc for the Nano), and compares the logs. */
import { mock } from "bun:test";
import { mkdirSync } from "node:fs";
import { type BoardId, getBoard } from "#boards";
import { compileProject } from "#compiler";
const ROOT = `${import.meta.dir}/..`;
const { MockHal, createBoard } = await import(`${ROOT}/test/std/mock-hal.ts`);
const HEAD = `import { board } from "@0xp/panio/board";
import type { f32, i8, i16, i32, u16, u32, u8 } from "@0xp/panio/hal";
import { Program, log, ms, sleep, type Result, ok, err } from "@0xp/panio/std";
`;
export async function compare(id: string, body: string, boardId: BoardId = "arduino-nano") {
  const dir = `${import.meta.dir}/temp/run/${id}`; mkdirSync(dir, { recursive: true });
  const src = HEAD + body; await Bun.write(`${dir}/main.ts`, `// @ts-nocheck\n${src}`);
  const { diagnostics, output } = await compileProject({ board: getBoard(boardId), entry: "main.ts", projectRoot: dir, virtualFiles: { "main.ts": src } });
  if (!output) return `rejected: ${diagnostics.map((d) => `${d.line - 3}: ${d.code} ${d.message.slice(0, 110)}`).join(" | ")}`;
  await Bun.write(`${dir}/app.c`, output.source); await Bun.write(`${dir}/panio_gen.h`, output.header);
  if (boardId === "arduino-nano") {
    const gcc = `${process.env.HOME}/Library/Arduino15/packages/arduino/tools/avr-gcc/7.3.0-atmel3.6.1-arduino7/bin/avr-gcc`;
    const avr = Bun.spawnSync([gcc, "-std=c11", "-Os", "-Wall", "-Wextra", "-Werror", "-Wno-type-limits", "-Wno-tautological-compare", "-Wno-error=sign-compare", "-mmcu=atmega328p", "-DF_CPU=16000000UL", "-DPANIO_MAX_TASKS=8", "-DPANIO_MAX_WATCHERS=8", "-DPANIO_MAX_EVENTS=8", "-DPANIO_MAX_TIMERS=4", "-DPANIO_ISR_RING_CAP=16", "-Iruntime/include", "-Iruntime/rt", `-I${dir}`, "-c", `${dir}/app.c`, "-o", `${dir}/avr.o`], { cwd: ROOT });
    /** GCC 7 says this of any `4294967295 - x`, also after the casts that make the comparison right. */
    const warnings = avr.stderr.toString().split("\n").filter((line) => line.includes("warning:") && !line.includes("comparison of promoted ~unsigned"));
    if (avr.exitCode !== 0 || warnings.length) return `AVR ERROR ${avr.stderr.toString().slice(0, 500)}`;
  }
  const cc = Bun.spawnSync(["cc", "-std=c11", "-O1", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all", "-Wall", "-Wextra", "-Werror", "-Wno-tautological-compare", "-DPANIO_HOST_TEST", ...(output.source.includes("g_rt1") ? ["-DPANIO_CORES=2"] : []), "-Iruntime/include", "-Iruntime/rt", "-Itest/runtime", "-Itest/compiler", `-I${dir}`, "runtime/rt/panio_rt.c", "test/runtime/mock_hal.c", "test/compiler/arrays.c", `${dir}/app.c`, "-o", `${dir}/app`, "-lm"], { cwd: ROOT });
  if (cc.exitCode) return `C ERROR ${cc.stderr.toString().slice(0, 600)}`;
  const run = Bun.spawnSync([`${dir}/app`], { timeout: 10_000 }); const c = run.stdout.toString();
  if (run.exitCode !== 0) return `C CRASH ${run.stderr.toString().slice(0, 500)}`;
  const sim = new MockHal(); const board = createBoard(sim.hal, 2);
  await mock.module("@0xp/panio/board", () => ({ board })); await import(`${dir}/main.ts`); await sim.advance(2000);
  const js = sim.logs.join("");
  if (js === c) return `same ${JSON.stringify(js.slice(0, 70))}`;
  let at = 0; while (js[at] === c[at]) at++;
  const around = (text: string) => JSON.stringify(text.slice(Math.max(0, at - 60), at + 60));
  return `DIFFERENT at ${at}\n   js: ${around(js)}\n   c:  ${around(c)}`;
}
