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
/** Behaves like `runtime/rt/panio_heap.c`, but moves data on every change and lets ASan see all memory. */
const MALLOC_HEAP = `#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include "panio_heap.h"
typedef struct { _Alignas(max_align_t) size_t bytes; uint16_t rc; } head_t;
static size_t used, peak;
static head_t *head(const void *ptr) { return (head_t *)(uintptr_t)ptr - 1; }
void panio_heap_init(void *region, size_t bytes) { (void)region; (void)bytes; }
void *panio_heap_alloc(size_t bytes, const char *file, uint16_t line) {
  (void)file; (void)line;
  if (bytes == 0) return NULL;
  head_t *made = malloc(sizeof *made + bytes);
  memset(made + 1, 0xa5, bytes); made->bytes = bytes; made->rc = 1; used += bytes;
  if (used > peak) peak = used;
  return made + 1;
}
void panio_heap_free(void *ptr) { if (ptr) { used -= head(ptr)->bytes; free(head(ptr)); } }
void *panio_heap_realloc(void *ptr, size_t bytes, const char *file, uint16_t line) {
  void *moved = panio_heap_alloc(bytes, file, line);
  if (ptr && moved) { memcpy(moved, ptr, bytes < head(ptr)->bytes ? bytes : head(ptr)->bytes); head(moved)->rc = head(ptr)->rc; }
  panio_heap_free(ptr);
  return moved;
}
void panio_heap_retain(void *ptr, const char *file, uint16_t line) { (void)file; (void)line; assert(head(ptr)->rc > 0); head(ptr)->rc++; }
uint16_t panio_heap_rc(const void *ptr) { return head(ptr)->rc; }
bool panio_heap_dec(void *ptr) { assert(head(ptr)->rc > 0); return --head(ptr)->rc == 0; }
bool panio_heap_release(void *ptr) { bool last = panio_heap_dec(ptr); if (last) panio_heap_free(ptr); return last; }
uint16_t panio_heap_next_cap(uint16_t cap, uint16_t needed, const char *file, uint16_t line) { (void)file; (void)line; return needed > cap ? needed : cap; }
void *panio_heap_grow_array(void *data, uint16_t *cap, uint16_t needed, size_t size, const char *file, uint16_t line) {
  if (needed <= *cap) return data;
  *cap = needed;
  return panio_heap_realloc(data, needed * size, file, line);
}
size_t panio_heap_used(void) { return used; }
size_t panio_heap_peak(void) { return peak; }
size_t panio_heap_capacity(void) { return SIZE_MAX; }
`;
/** Runs the app; when all tasks are done, only state fields and module-level names may keep arrays. */
function heapMain(source: string, header: string): string {
  const fields = header.match(/typedef struct \{([^}]*)\} panio_state_t;/u)?.[1] ?? "";
  const roots = [
    ...[...fields.matchAll(/panio_array_\w+ \*(\w+);/gu)].map(([, name]) => `g_state.${name}`),
    ...[...source.matchAll(/^static panio_array_\w+ \*(\w+);/gmu)].map(([, name]) => name),
  ];
  const drops = roots.map((root) => `if (${root} && (${root}->flags & 2) && panio_heap_dec(${root})) { panio_heap_free(${root}->data); panio_heap_free(${root}); }`);
  return `#include "app.c"
#include "harness.h"
#include "panio_heap.h"
int main(void) {
  mock_reset(0); panio_app_init(); mock_run_for(panio_app_rt0(), 2000);
  fwrite(mock.log.bytes, 1, mock.log.len, stdout); fflush(stdout);
  ${drops.join("\n  ")}
  if (panio_heap_used() != 0) { fprintf(stderr, "LEAK of %u bytes", (unsigned)panio_heap_used()); return 1; }
  return 0;
}
`;
}
/** Gives arrays in flash an address that only the functions for reading flash understand, as on AVR. */
function separateFlash(source: string): string {
  return source
    .replaceAll(/= \{\(([^()]+\*)\)(\w+), (\d+, \d+, PANIO_ARR_FLASH)/gu, "= {($1)((char *)$2 + 0x40000000), $3")
    .replaceAll("PANIO_READ_FLASH(&value, &array->data[index], sizeof value);", "memcpy(&value, (const char *)&array->data[index] - 0x40000000, sizeof value);");
}
const FLAGS = ["-std=c11", "-O1", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all", "-Wall", "-Wextra", "-Werror", "-Wno-tautological-compare", "-DPANIO_HOST_TEST", "-Iruntime/include", "-Iruntime/rt"];
/** What the app logs on the host, with both allocators if it has a heap. */
async function runOnHost(dir: string, source: string, header: string, hasHeap: boolean): Promise<string> {
  const cores = source.includes("g_rt1") ? ["-DPANIO_CORES=2"] : [];
  /* Programs log more than the tests do. */
  const [mockSource, mockHeader] = await Promise.all(["c", "h"].map((name) => Bun.file(`${ROOT}/test/runtime/mock_hal.${name}`).text()));
  await Bun.write(`${dir}/mock_hal.c`, mockSource!); await Bun.write(`${dir}/mock_hal.h`, mockHeader!.replace("MOCK_CAPTURE 2048", "MOCK_CAPTURE 60000"));
  await Bun.write(`${dir}/malloc_heap.c`, MALLOC_HEAP); await Bun.write(`${dir}/main.c`, heapMain(source, header));
  const variants = hasHeap ? [["runtime/rt/panio_heap.c", `${dir}/main.c`], [`${dir}/malloc_heap.c`, `${dir}/main.c`]] : [["test/compiler/arrays.c", `${dir}/app.c`]];
  const logs = await Promise.all(variants.map(async (files, index) => {
    const cc = Bun.spawn(["cc", ...FLAGS, ...cores, `-I${dir}`, "-Itest/runtime", "-Itest/compiler", "runtime/rt/panio_rt.c", `${dir}/mock_hal.c`, ...files, "-o", `${dir}/app${index}`, "-lm"], { cwd: ROOT, stderr: "pipe" });
    const problems = await new Response(cc.stderr).text();
    if (await cc.exited) return `C ERROR ${problems.slice(0, 900)}`;
    const run = Bun.spawn([`${dir}/app${index}`], { timeout: 10_000, stderr: "pipe" });
    const [log, error] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    return (await run.exited) ? `C CRASH ${error.slice(0, 900)} after ${log.slice(-80)}` : log;
  }));
  return logs.find((log) => log.startsWith("C ")) ?? (logs.every((log) => log === logs[0]) ? logs[0]! : "C allocators DIFFERENT");
}
export async function compare(id: string, body: string, boardId: BoardId = "arduino-nano", heapBytes?: number) {
  const dir = `${import.meta.dir}/temp/run/${id}`; mkdirSync(dir, { recursive: true });
  const src = HEAD + body; await Bun.write(`${dir}/main.ts`, `// @ts-nocheck\n${src}`);
  const { diagnostics, output } = await compileProject({ board: getBoard(boardId), entry: "main.ts", projectRoot: dir, virtualFiles: { "main.ts": src }, ...(heapBytes && { heapBytes }) });
  if (!output) return `rejected: ${diagnostics.map((d) => `${d.line - 3}: ${d.code} ${d.message.slice(0, 110)}`).join(" | ")}`;
  await Bun.write(`${dir}/app.c`, output.source); await Bun.write(`${dir}/panio_gen.h`, output.header);
  if (boardId === "arduino-nano") {
    const gcc = `${process.env.HOME}/Library/Arduino15/packages/arduino/tools/avr-gcc/7.3.0-atmel3.6.1-arduino7/bin/avr-gcc`;
    const avr = Bun.spawnSync([gcc, "-std=c11", "-Os", "-Wall", "-Wextra", "-Werror", "-Wno-type-limits", "-Wno-tautological-compare", "-Wno-error=sign-compare", "-mmcu=atmega328p", "-DF_CPU=16000000UL", "-DPANIO_MAX_TASKS=8", "-DPANIO_MAX_WATCHERS=8", "-DPANIO_MAX_EVENTS=8", "-DPANIO_MAX_TIMERS=4", "-DPANIO_ISR_RING_CAP=16", "-Iruntime/include", "-Iruntime/rt", `-I${dir}`, "-c", `${dir}/app.c`, "-o", `${dir}/avr.o`], { cwd: ROOT });
    /** GCC 7 says this of any `4294967295 - x`, also after the casts that make the comparison right. */
    const warnings = avr.stderr.toString().split("\n").filter((line) => line.includes("warning:") && !line.includes("comparison of promoted ~unsigned"));
    if (avr.exitCode !== 0 || warnings.length) return `AVR ERROR ${avr.stderr.toString().slice(0, 500)}`;
  }
  /* Pointers are larger on the host. */
  const placed = boardId === "arduino-nano" ? separateFlash(output.source) : output.source;
  const roomy = placed.replace(/ g_heap\[\d+\]/u, " g_heap[65000]"); await Bun.write(`${dir}/app.c`, roomy);
  const c = await runOnHost(dir, roomy, output.header, roomy !== placed); if (/^C [A-Za-z]/u.test(c)) return c;
  const sim = new MockHal(); const board = createBoard(sim.hal, 2);
  await mock.module("@0xp/panio/board", () => ({ board })); await import(`${dir}/main.ts`); await sim.advance(2000);
  const js = sim.logs.join("");
  if (js === c) return `same ${JSON.stringify(js.slice(0, 70))}`;
  await Bun.write(`${dir}/js.log`, js); await Bun.write(`${dir}/c.log`, c);
  let at = 0; while (js[at] === c[at]) at++;
  const around = (text: string) => JSON.stringify(text.slice(Math.max(0, at - 60), at + 60));
  return `DIFFERENT at ${at}\n   js: ${around(js)}\n   c:  ${around(c)}`;
}
