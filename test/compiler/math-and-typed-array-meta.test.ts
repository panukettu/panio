import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { doctor } from "#builder";

import { compile, compiledC, execute, runCommand } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { f32, i32, u32 } from "@0xp/panio/hal";
import { Program, log } from "@0xp/panio/std";
`;

async function runApp(body: string, heapBytes?: number): Promise<string> {
  return execute({
    board: "pico",
    source: `${PRELUDE}${body}`,
    harness: heapBytes === undefined ? "test/compiler/arrays.c" : "test/compiler/array-heap.c",
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

describe("Math.asinh, Math.acosh, Math.atanh", () => {
  test("executes asinh, acosh, and atanh at runtime including edge cases", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          zero: 0 as f32,
          negZero: -0 as f32,
          tiny: 0.0001 as f32,
          half: 0.5 as f32,
          negHalf: -0.5 as f32,
          nearOne: 0.999 as f32,
          one: 1 as f32,
          negOne: -1 as f32,
          justOverOne: 1.0001 as f32,
          two: 2 as f32,
          huge: 1_000_000 as f32,
          negHuge: -1_000_000 as f32,
          posInf: Infinity as f32,
          negInf: -Infinity as f32,
          none: NaN as f32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const asNegZero = Object.is(Math.asinh(s.negZero), -0);
        const atNegZero = Object.is(Math.atanh(s.negZero), -0);
        log(
          \`asinh:\${Math.asinh(s.zero).toFixed(4)}:\${asNegZero}:\${Math.asinh(s.one).toFixed(4)}:\${Math.asinh(s.negOne).toFixed(4)}:\${(Math.asinh(s.tiny) * 10000).toFixed(4)}:\${Math.asinh(s.huge).toFixed(4)}:\${Math.asinh(s.negHuge).toFixed(4)}:\${Math.asinh(s.posInf)}:\${Math.asinh(s.negInf)}:\${Math.asinh(s.none)} \`,
        );
        log(
          \`acosh:\${Math.acosh(s.one).toFixed(4)}:\${Math.acosh(s.justOverOne).toFixed(4)}:\${Math.acosh(s.two).toFixed(4)}:\${Math.acosh(s.huge).toFixed(4)}:\${Math.acosh(s.posInf)}:\${Math.acosh(s.half)}:\${Math.acosh(s.zero)}:\${Math.acosh(s.negOne)}:\${Math.acosh(s.negInf)}:\${Math.acosh(s.none)} \`,
        );
        log(
          \`atanh:\${Math.atanh(s.zero).toFixed(4)}:\${atNegZero}:\${Math.atanh(s.half).toFixed(4)}:\${Math.atanh(s.negHalf).toFixed(4)}:\${(Math.atanh(s.tiny) * 10000).toFixed(4)}:\${Math.atanh(s.nearOne).toFixed(3)}:\${Math.atanh(s.one)}:\${Math.atanh(s.negOne)}:\${Math.atanh(s.two)}:\${Math.atanh(s.negInf)}:\${Math.atanh(s.none)}\`,
        );
      });
    `);
    const expected = [
      `asinh:${Math.asinh(0).toFixed(4)}:true:${Math.asinh(1).toFixed(4)}:${Math.asinh(-1).toFixed(4)}:${(Math.asinh(Math.fround(0.0001)) * 10000).toFixed(4)}:${Math.asinh(1_000_000).toFixed(4)}:${Math.asinh(-1_000_000).toFixed(4)}:Infinity:-Infinity:NaN`,
      `acosh:${Math.acosh(1).toFixed(4)}:${Math.acosh(Math.fround(1.0001)).toFixed(4)}:${Math.acosh(2).toFixed(4)}:${Math.acosh(1_000_000).toFixed(4)}:Infinity:NaN:NaN:NaN:NaN:NaN`,
      `atanh:${Math.atanh(0).toFixed(4)}:true:${Math.atanh(0.5).toFixed(4)}:${Math.atanh(-0.5).toFixed(4)}:${(Math.atanh(Math.fround(0.0001)) * 10000).toFixed(4)}:${Math.atanh(Math.fround(0.999)).toFixed(3)}:Infinity:-Infinity:NaN:NaN:NaN`,
    ].join(" ");
    expect(out).toBe(expected);
  });

  test("folds pure asinh/acosh/atanh at compile time and preserves f32 typing", async () => {
    const source = `
      const A = Math.asinh(1);
      const B = Math.acosh(2);
      const C = Math.atanh(0.5);
      const program = new Program(board, {
        state: {
          fa: Math.asinh(0),
          fb: Math.acosh(1),
          fc: Math.atanh(0),
        },
      });
      program.spawn(async () => {
        program.state.fa = 0.25;
        program.state.fb = 0.5;
        program.state.fc = 0.75;
        log(\`\${A.toFixed(4)}:\${B.toFixed(4)}:\${C.toFixed(4)}|\${program.state.fa}:\${program.state.fb}:\${program.state.fc}\`);
      });
    `;
    const { diagnostics, output } = await compile({ board: "pico", source: `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
    expect(output?.source).not.toContain("panio_asinh_f32");
    expect(output?.source).not.toContain("panio_acosh_f32");
    expect(output?.source).not.toContain("panio_atanh_f32");

    const out = await runApp(source);
    expect(out).toBe(
      `${Math.asinh(1).toFixed(4)}:${Math.acosh(2).toFixed(4)}:${Math.atanh(0.5).toFixed(4)}|0.25:0.5:0.75`,
    );
  });

  test("AVR fallback formulas match libm across small, medium, large, and boundary inputs", async () => {
    const mathC = await Bun.file(
      join(import.meta.dir, "../../packages/compiler/src/drivers/math.c"),
    ).text();
    const start = mathC.indexOf("/* @snippet panio_asinh_f32 */");
    const end = mathC.indexOf("/* @snippet panio_random */");
    const snippets = mathC.slice(start, end);
    const harness = `
#define __AVR__ 1
#include <math.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>

${snippets}

static void check_close(const char *name, float got, float want, float tol) {
  if (isnan(want)) {
    if (!isnan(got)) { fprintf(stderr, "%s: got %g want NaN\\n", name, got); exit(1); }
    return;
  }
  if (isinf(want)) {
    if (!isinf(got) || signbit(got) != signbit(want)) {
      fprintf(stderr, "%s: got %g want %g\\n", name, got, want); exit(1);
    }
    return;
  }
  if (want == 0.0f) {
    if (got != 0.0f || signbit(got) != signbit(want)) {
      fprintf(stderr, "%s: sign/zero mismatch got %g want %g\\n", name, got, want); exit(1);
    }
    return;
  }
  float rel = fabsf(got - want) / (fabsf(want) > 1e-6f ? fabsf(want) : 1.0f);
  if (!(rel <= tol)) {
    fprintf(stderr, "%s: got %.8g want %.8g (rel %.3g > %.3g)\\n", name, got, want, rel, tol);
    exit(1);
  }
}

int main(void) {
  float as_xs[] = {0.0f, -0.0f, 1e-5f, -1e-5f, 0.5f, -0.5f, 1.0f, -1.0f, 100.0f, 4095.0f, 4096.0f, 1e6f, -1e6f, INFINITY, -INFINITY, NAN};
  for (size_t i = 0; i < sizeof as_xs / sizeof as_xs[0]; i++) {
    check_close("asinh", panio_asinh_f32(as_xs[i]), asinhf(as_xs[i]), 1e-5f);
  }
  float ac_xs[] = {-INFINITY, -1.0f, 0.0f, 0.5f, 1.0f, 1.0001f, 2.0f, 10.0f, 4095.0f, 4096.0f, 1e6f, INFINITY, NAN};
  for (size_t i = 0; i < sizeof ac_xs / sizeof ac_xs[0]; i++) {
    check_close("acosh", panio_acosh_f32(ac_xs[i]), acoshf(ac_xs[i]), 1e-5f);
  }
  float at_xs[] = {-INFINITY, -2.0f, -1.0f, -0.999f, -0.5f, -1e-5f, -0.0f, 0.0f, 1e-5f, 0.5f, 0.999f, 1.0f, 2.0f, INFINITY, NAN};
  for (size_t i = 0; i < sizeof at_xs / sizeof at_xs[0]; i++) {
    check_close("atanh", panio_atanh_f32(at_xs[i]), atanhf(at_xs[i]), 1e-5f);
  }
  puts("ok");
  return 0;
}
`;
    const dir = await mkdtemp(join(tmpdir(), "panio-avr-math-"));
    const src = join(dir, "check.c");
    const bin = join(dir, "check");
    try {
      await Bun.write(src, harness);
      await runCommand([
        "cc",
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Wpedantic",
        "-Werror",
        "-Os",
        src,
        "-o",
        bin,
        "-lm",
      ]);
      const out = await runCommand([bin]);
      expect(out.trim()).toBe("ok");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe("TypedArray.BYTES_PER_ELEMENT and byteLength", () => {
  test("supports static and instance BYTES_PER_ELEMENT on all 7 TypedArrays and impure receivers", async () => {
    const out = await runApp(`
      const S_I8 = Int8Array.BYTES_PER_ELEMENT;
      const S_U8 = Uint8Array.BYTES_PER_ELEMENT;
      const S_I16 = Int16Array.BYTES_PER_ELEMENT;
      const S_U16 = Uint16Array.BYTES_PER_ELEMENT;
      const S_I32 = Int32Array.BYTES_PER_ELEMENT;
      const S_U32 = Uint32Array.BYTES_PER_ELEMENT;
      const S_F32 = Float32Array.BYTES_PER_ELEMENT;
      const SIZED = new Uint8Array(4 * Float32Array.BYTES_PER_ELEMENT);
      const FLASH_U16 = new Uint16Array([10, 20, 30]);

      const program = new Program(board, {
        state: {
          calls: 0 as i32,
          st: new Int32Array([1, 2]),
        },
      });

      function makeF32(): Float32Array {
        program.state.calls += 1;
        return new Float32Array([1.5, 2.5]);
      }

      function paramBpe(a: Int16Array, b: Uint32Array): i32 {
        return a.BYTES_PER_ELEMENT * 10 + b.BYTES_PER_ELEMENT;
      }

      program.spawn(async () => {
        const i8 = new Int8Array(2);
        const u8 = new Uint8Array(2);
        const i16 = new Int16Array(2);
        const u16 = new Uint16Array(2);
        const i32 = new Int32Array(2);
        const u32 = new Uint32Array(2);
        const f32 = new Float32Array(2);
        const rev = new Int16Array([1, 2, 3]);
        const b1 = makeF32().BYTES_PER_ELEMENT;
        const b2 = rev.reverse().BYTES_PER_ELEMENT;
        log(
          \`static:\${S_I8},\${S_U8},\${S_I16},\${S_U16},\${S_I32},\${S_U32},\${S_F32}|len=\${SIZED.length} \`,
        );
        log(
          \`inst:\${i8.BYTES_PER_ELEMENT},\${u8.BYTES_PER_ELEMENT},\${i16.BYTES_PER_ELEMENT},\${u16.BYTES_PER_ELEMENT},\${i32.BYTES_PER_ELEMENT},\${u32.BYTES_PER_ELEMENT},\${f32.BYTES_PER_ELEMENT} \`,
        );
        log(
          \`other:\${FLASH_U16.BYTES_PER_ELEMENT},\${program.state.st.BYTES_PER_ELEMENT},\${paramBpe(i16, u32)},\${b1},\${b2},\${program.state.calls},\${rev[0]!}\`,
        );
      });
    `);
    expect(out).toBe("static:1,1,2,2,4,4,4|len=16 inst:1,1,2,2,4,4,4 other:2,4,24,4,2,1,3");
  });

  test("computes byteLength on fixed, flash, state, parameter, destructured, and >65535 buffers", async () => {
    const out = await runApp(`
      const FLASH_F32 = new Float32Array([1.0, 2.0, 3.0]);
      const CONST_BL = FLASH_F32.byteLength;
      const BIG_CONST = new Float32Array(20_000);
      const BIG_CONST_BL = BIG_CONST.byteLength;

      const program = new Program(board, {
        state: {
          st16: new Int16Array([1, 2, 3, 4]),
          calls: 0 as i32,
        },
      });

      function measureF32(xs: Float32Array): u32 {
        return xs.byteLength;
      }

      function measureU16(xs: Uint16Array): u32 {
        const { length, byteLength: bl, BYTES_PER_ELEMENT: bpe } = xs;
        return length + bl + bpe;
      }

      function makeI32(): Int32Array {
        program.state.calls += 1;
        return new Int32Array([10, 20, 30]);
      }

      program.spawn(async () => {
        const i8 = new Int8Array(3);
        const u8 = new Uint8Array(5);
        const i16 = new Int16Array(3);
        const u16 = new Uint16Array([1, 2, 3, 4]);
        const i32 = new Int32Array(2);
        const u32 = new Uint32Array(4);
        const f32 = new Float32Array(20_000);
        const { length: fLen, byteLength: fBl, BYTES_PER_ELEMENT: fBpe } = u16;
        const { byteLength: impBl, BYTES_PER_ELEMENT: impBpe } = makeI32();
        const sliced = u16.slice(1, 3);
        log(
          \`fixed:\${i8.byteLength},\${u8.byteLength},\${i16.byteLength},\${u16.byteLength},\${i32.byteLength},\${u32.byteLength},\${CONST_BL} \`,
        );
        log(
          \`big:\${BIG_CONST_BL},\${f32.byteLength},\${measureF32(f32)} \`,
        );
        log(
          \`param:\${measureU16(u16)},\${program.state.st16.byteLength},\${sliced.byteLength} \`,
        );
        log(\`dest:\${fLen},\${fBl},\${fBpe}|\${impBl},\${impBpe},\${program.state.calls}\`);
      });
    `);
    expect(out).toBe("fixed:3,5,6,8,8,16,12 big:80000,80000,80000 param:14,8,4 dest:4,8,2|12,4,1");
  });

  test("keeps readonly flash typed arrays in PROGMEM when reading byteLength and BYTES_PER_ELEMENT", async () => {
    const source = `${PRELUDE}
      const LUT = new Float32Array([1.5, 2.5, 3.5]);
      const program = new Program(board, { state: { idx: 1 as i32 } });
      program.spawn(async () => {
        log(\`\${LUT[program.state.idx] ?? 0}:\${LUT.byteLength}:\${LUT.BYTES_PER_ELEMENT}\`);
      });
    `;
    const { diagnostics, output } = await compile({ board: "arduino-nano", source });
    expect(diagnostics).toEqual([]);
    expect(output?.source).toContain("PANIO_PROGMEM");
  });

  test("supports heap let/conditional typed arrays and optional ?.byteLength / ?.BYTES_PER_ELEMENT", async () => {
    const out = await runApp(
      `
      const program = new Program(board, {
        state: { flag: true },
      });

      function maybeBuf(want: boolean): Float32Array | undefined {
        return want ? new Float32Array([1.0, 2.0, 3.0]) : undefined;
      }

      program.spawn(async () => {
        let cur: Uint16Array = new Uint16Array(3);
        cur = program.state.flag ? new Uint16Array([1, 2, 3, 4, 5]) : cur;
        const picked = program.state.flag ? cur : new Uint16Array(1);
        const present: Float32Array | undefined = maybeBuf(true);
        const missing: Float32Array | undefined = maybeBuf(false);
        const rows: Float32Array[] = [new Float32Array([1.0, 2.0])];
        log(
          \`heap:\${cur.byteLength},\${cur.BYTES_PER_ELEMENT},\${picked.byteLength} \`,
        );
        log(
          \`opt:\${present?.byteLength ?? -1},\${missing?.byteLength ?? -1},\${present?.BYTES_PER_ELEMENT ?? -1},\${missing?.BYTES_PER_ELEMENT ?? -1} \`,
        );
        log(\`row:\${rows[0]?.byteLength ?? -1},\${rows[2]?.byteLength ?? -1}\`);
      });
    `,
      2048,
    );
    expect(out).toBe("heap:10,2,10 opt:12,-1,4,-1 row:8,-1");
  });

  test("rejects byteLength and BYTES_PER_ELEMENT on plain arrays", async () => {
    const { diagnostics } = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board);
        program.spawn(async () => {
          const xs = [1, 2, 3];
          log(\`\${(xs as unknown as { byteLength: number }).byteLength}\`);
        });
      `,
    });
    expect(diagnostics.length).toBeGreaterThan(0);
  });

  test.skipIf(!avr)(
    "compiles Math.asinh/acosh/atanh and TypedArray metadata cleanly with avr-gcc",
    async () => {
      const source = `${PRELUDE}
        const LUT = new Float32Array([1.0, 2.0, 3.0]);
        const STRIDE = Int16Array.BYTES_PER_ELEMENT * 4;
        const program = new Program(board, {
          state: {
            x: 0.5 as f32,
            y: 2.0 as f32,
            idx: 1 as i32,
            buf: new Uint16Array(4),
          },
        });

        function bytesOf(xs: Uint16Array): u32 {
          const { byteLength, BYTES_PER_ELEMENT } = xs;
          return byteLength + BYTES_PER_ELEMENT;
        }

        program.spawn(async () => {
          const s = program.state;
          const a = Math.asinh(s.x);
          const b = Math.acosh(s.y);
          const c = Math.atanh(s.x);
          const total = bytesOf(s.buf) + LUT.byteLength + STRIDE;
          log(\`\${a} \${b} \${c} \${total} \${LUT[s.idx] ?? 0}\`);
        });
      `;
      const c = await compiledC({ board: "arduino-nano", source }, avr);
      expect(c).toContain("panio_asinh_f32");
      expect(c).toContain("panio_acosh_f32");
      expect(c).toContain("panio_atanh_f32");
      expect(c).toContain("PANIO_PROGMEM");
    },
  );
});
