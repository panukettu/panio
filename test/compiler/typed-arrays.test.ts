import { describe, expect, test } from "bun:test";

import { doctor } from "#builder";

import { compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

function app(body: string, state = ""): string {
  return `import { board } from "@0xp/panio/board";
import type { f32, i8, i32, u32 } from "@0xp/panio/hal";
import { Program, log, ms, sleep } from "@0xp/panio/std";
const program = new Program(board, { state: { ${state} }, devices: {} });
${body}`;
}

async function runApp(body: string, state = "", heapBytes?: number): Promise<string> {
  return execute({
    board: "pico",
    source: app(body, state),
    harness: heapBytes === undefined ? "test/compiler/arrays.c" : "test/compiler/array-heap.c",
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

describe("typed arrays (Int8Array, Int32Array, Uint32Array, Float32Array)", () => {
  test("zero-initialized fixed-size buffers and literal initializers with boundary values", async () => {
    const out = await runApp(`
      function makeI8(): Int8Array { return new Int8Array(4); }
      function makeI32(): Int32Array { return new Int32Array(3); }
      function makeU32(): Uint32Array { return new Uint32Array(2); }
      function makeF32(): Float32Array { return new Float32Array(3); }

      const i8s = new Int8Array([-128, -1, 0, 127]);
      const i32s = new Int32Array([-2_147_483_648, -42, 0, 2_147_483_647]);
      const u32s = new Uint32Array([0, 2_147_483_648, 3_000_000_000, 4_294_967_295]);
      const f32s = new Float32Array([-3.25, -0, 0.5, 1.25, NaN, Infinity, -Infinity]);
      const empty = new Float32Array(0);

      program.spawn(async () => {
        for (let round = 0; round < 2; round++) {
          const z8 = makeI8();
          const z32 = makeI32();
          const zu = makeU32();
          const zf = makeF32();
          log(\`z\${round}:\${z8.length},\${z8[3] ?? 9},\${z32[2] ?? 9},\${zu[1] ?? 9},\${zf[2] ?? 9} \`);
          z8[3] = -5;
          z32[2] = -9;
          zu[1] = 7;
          zf[2] = 1.5;
        }
        let oob = 4;
        log(\`i8:\${i8s[0]!},\${i8s[1]!},\${i8s[2]!},\${i8s[3]!},\${i8s[oob] ?? 99} \`);
        log(\`i32:\${i32s[0]!},\${i32s[1]!},\${i32s[2]!},\${i32s[3]!} \`);
        log(\`u32:\${u32s[0]!},\${u32s[1]!},\${u32s[2]!},\${u32s[3]!} \`);
        const negZero = 1 / f32s[1]! < 0;
        const isNan = f32s[4]! !== f32s[4]!;
        const isPosInf = f32s[5]! > 1_000_000 && f32s[5]! === f32s[5]!;
        const isNegInf = f32s[6]! < -1_000_000 && f32s[6]! === f32s[6]!;
        const sum = f32s[0]! + f32s[2]! + f32s[3]!;
        log(\`f32:\${f32s[0]!},\${f32s[2]!},\${f32s[3]!},\${sum},\${negZero},\${isNan},\${isPosInf},\${isNegInf},e=\${empty.length}\`);
      });
    `);
    expect(out).toBe(
      "z0:4,0,0,0,0 z1:4,0,0,0,0 i8:-128,-1,0,127,99 i32:-2147483648,-42,0,2147483647 u32:0,2147483648,3000000000,4294967295 f32:-3.25,0.5,1.25,-1.5,true,true,true,true,e=0",
    );
  });

  test("passing to functions, program.state, and for...of iteration", async () => {
    const out = await runApp(
      `
      function sumI8(xs: Int8Array): i32 {
        let total = 0;
        for (const v of xs) total += v;
        return total;
      }
      function bumpI32(xs: Int32Array, delta: i32): void {
        for (let i = 0; i < xs.length; i++) xs[i] = xs[i]! + delta;
      }
      function maxU32(xs: Uint32Array): u32 {
        let best: u32 = 0;
        for (const v of xs) {
          if (v > best) best = v;
        }
        return best;
      }
      function scaleF32(xs: Float32Array, factor: f32): f32 {
        let acc: f32 = 0;
        for (let i = 0; i < xs.length; i++) {
          xs[i] = xs[i]! * factor;
          acc += xs[i]!;
        }
        return acc;
      }

      program.spawn(async () => {
        const localI8 = new Int8Array([-10, 25, -5]);
        await sleep(ms(1));
        program.state.i8s[0] = -120;
        program.state.i8s[1] = 50;
        bumpI32(program.state.i32s, 10);
        const top = maxU32(program.state.u32s);
        const totalF = scaleF32(program.state.f32s, 2);
        log(\`i8:\${sumI8(localI8)},\${sumI8(program.state.i8s)} \`);
        log(\`i32:\${program.state.i32s[0]!},\${program.state.i32s[1]!} \`);
        log(\`u32:\${top} \`);
        log(\`f32:\${program.state.f32s[0]!},\${program.state.f32s[1]!},\${totalF}\`);
      });
      `,
      `i8s: new Int8Array(2),
       i32s: new Int32Array([-100, 200]),
       u32s: new Uint32Array([100, 3_500_000_000, 42]),
       f32s: new Float32Array([-1.5, 2.25])`,
    );
    expect(out).toBe("i8:10,-70 i32:-90,210 u32:3500000000 f32:-3,4.5,1.5");
  });

  test("array methods (fill, reverse, sort, reduce, map, slice, includes, indexOf, at)", async () => {
    const out = await runApp(`
      program.spawn(async () => {
        const bs = new Int8Array(4);
        bs.fill(-7, 1, 3);
        bs[0] = 10;
        bs[3] = -128;
        bs.sort((a, b) => a - b);
        const bSum = bs.reduce((acc, x) => acc + x, 0);
        const bSlice = bs.slice(1, 3);
        const bMapped = bSlice.map((x) => x + 1);
        log(\`i8:\${bs.join(",")}|sum=\${bSum}|m=\${bMapped.join(",")}|at=\${bs.at(-1) ?? 0},\${bs.at(9) ?? 99}|inc=\${bs.includes(-128)}|idx=\${bs.indexOf(-7)} \`);

        const is = new Int32Array([2_147_483_647, -2_147_483_648, 0, -5]);
        is.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        is.reverse();
        log(\`i32:\${is.join(",")}|at=\${is.at(-1) ?? 0} \`);

        const us = new Uint32Array([4_000_000_000, 10, 3_000_000_000, 0]);
        us.sort((a, b) => a - b);
        const uSum = us.reduce((acc, x) => acc + x, 0);
        log(\`u32:\${us.join(",")}|sum=\${uSum}|inc=\${us.includes(3_000_000_000)} \`);

        const fs = new Float32Array([3.5, -1.25, 0.5, -2.0]);
        fs.sort((a, b) => a - b);
        const fPos = fs.filter((x) => x > 0);
        const fSum = fs.reduce((acc, x) => acc + x, 0);
        const fWithNan = new Float32Array([1.5, NaN, -0]);
        log(\`f32:\${fs.join(",")}|pos=\${fPos.join(",")}|sum=\${fSum}|nan=\${fWithNan.includes(NaN)},\${fWithNan.indexOf(NaN)}|z=\${fWithNan.indexOf(0)} \`);

        const u8 = new Uint8Array([3, 1, 2]);
        u8.sort((a, b) => a - b);
        log(\`u8:\${u8.join(",")}\`);
      });
    `);
    expect(out).toBe(
      "i8:-128,-7,-7,10|sum=-132|m=-6,-6|at=10,99|inc=true|idx=1 i32:2147483647,0,-5,-2147483648|at=-2147483648 u32:0,10,3000000000,4000000000|sum=7000000010|inc=true f32:-2,-1.25,0.5,3.5|pos=0.5,3.5|sum=0.75|nan=true,-1|z=2 u8:1,2,3",
    );
  });

  test("keeps fixed element types on unannotated typed array copies", async () => {
    const out = await runApp(
      `
      program.spawn(async () => {
        const i8 = new Int8Array([127]).map((x) => x + 1);
        const u8 = new Uint8Array([255]).map((x) => x + 1);
        const sliced = new Int8Array([1, 2]).slice(0);
        const big: i32 = program.state.flag ? 300 : 1;
        sliced[0] = big;
        log(\`\${i8[0]!}:\${u8[0]!}:\${sliced[0]!}\`);
      });
    `,
      "flag: true",
    );
    expect(out).toBe("-128:0:44");

    const lossy = await compile({
      board: "pico",
      source: app(`
        program.spawn(async () => {
          const m = new Uint8Array([1]).map((x) => x / 2);
          log(\`\${m[0]!}\`);
        });
      `),
    });
    expect(lossy.diagnostics.some((d) => d.code === "LOSSY_NUMBER")).toBe(true);
  });

  test("heap mode supports let reassignment, conditional choice, and state replacement without leaks", async () => {
    const out = await runApp(
      `
      program.spawn(async () => {
        let cur: Float32Array = new Float32Array([1.5, -2.5]);
        cur = program.state.flag ? new Float32Array([0.25, 0.75, 1.0]) : cur;
        const picked = program.state.flag ? cur : new Float32Array([9.0]);
        const part = picked.slice(1);
        program.state.buf = new Int32Array([-10, 20, -30]);
        let neg: Int8Array = new Int8Array([-128, 127]);
        neg = neg.map((x) => x);
        let big: Uint32Array = new Uint32Array([3_000_000_000]);
        big = new Uint32Array([4_000_000_000, 1]);
        log(\`f:\${part.join(",")}|i32:\${program.state.buf.join(",")}|i8:\${neg.join(",")}|u32:\${big.join(",")}\`);
      });
      `,
      "flag: true, buf: new Int32Array(2)",
      2048,
    );
    expect(out).toBe("f:0.75,1|i32:-10,20,-30|i8:-128,127|u32:4000000000,1");
  });

  const flashSource = app(`
    const T_I8 = new Int8Array([-128, 0, 127]);
    const T_I32 = new Int32Array([-2_147_483_648, 42, 2_147_483_647]);
    const T_U32 = new Uint32Array([0, 3_000_000_000, 4_294_967_295]);
    const T_F32 = new Float32Array([-1.5, -0, 0.25, 3.5, NaN, Infinity, -Infinity]);

    program.spawn(async () => {
      let s8: i32 = 0;
      for (const v of T_I8) s8 += v;
      let s32: i32 = 0;
      for (let i = 0; i < T_I32.length; i++) s32 += T_I32[i]!;
      let su: u32 = 0;
      for (const v of T_U32) {
        if (v > su) su = v;
      }
      let sf: f32 = 0;
      for (let i = 0; i < 4; i++) sf += T_F32[i]!;
      const special = T_F32[4]! !== T_F32[4]! && T_F32[5]! > 0 && T_F32[6]! < 0;
      log(\`\${s8}:\${s32}:\${su}:\${sf}:\${special}\`);
    });
  `);

  test("keeps readonly typed array tables in flash and reads them cleanly on AVR", async () => {
    const { diagnostics, output } = await compile({ board: "arduino-nano", source: flashSource });
    expect(diagnostics).toEqual([]);
    const c = output?.source ?? "";
    expect(c).toContain("static const int8_t ");
    expect(c).toContain("static const int32_t ");
    expect(c).toContain("static const uint32_t ");
    expect(c).toContain("static const float ");
    expect(c).toContain("PANIO_PROGMEM");
    expect(c).toContain("PANIO_READ_U8(");
    expect(c).toContain("panio_read_int32_t(");
    expect(c).toContain("panio_read_uint32_t(");
    expect(c).toContain("panio_read_float(");

    const out = await execute({
      board: "pico",
      source: flashSource,
      harness: "test/compiler/arrays.c",
    });
    expect(out).toBe("-1:41:4294967295:2.25:true");
  });

  test.skipIf(!avr)("compiles flash typed array tables cleanly with avr-gcc", async () => {
    await compiledC({ board: "arduino-nano", source: flashSource }, avr);
  });

  test.each([
    ["Int8Array > 127", "const a = new Int8Array([128]); log(`${a[0]!}`);", "NUMBER_RANGE"],
    ["Int8Array < -128", "const a = new Int8Array([-129]); log(`${a[0]!}`);", "NUMBER_RANGE"],
    [
      "Int32Array > INT32_MAX",
      "const a = new Int32Array([2_147_483_648]); log(`${a[0]!}`);",
      "NUMBER_RANGE",
    ],
    [
      "Int32Array < INT32_MIN",
      "const a = new Int32Array([-2_147_483_649]); log(`${a[0]!}`);",
      "NUMBER_RANGE",
    ],
    ["Uint32Array negative", "const a = new Uint32Array([-1]); log(`${a[0]!}`);", "NUMBER_RANGE"],
    [
      "Uint32Array > UINT32_MAX",
      "const a = new Uint32Array([4_294_967_296]); log(`${a[0]!}`);",
      "NUMBER_RANGE",
    ],
    ["Int8Array fractional", "const a = new Int8Array([1.5]); log(`${a[0]!}`);", "LOSSY_NUMBER"],
    [
      "Float32Array negative length",
      "const a = new Float32Array(-1); log(`${a.length}`);",
      "NOT_CONSTANT",
    ],
    [
      "Int8Array out-of-bounds constant index",
      "const a = new Int8Array([1, 2]); log(`${a[2] ?? 0}`);",
      "ARRAY_INDEX",
    ],
  ])("reports %s diagnostic", async (_, snippet, code) => {
    const { diagnostics } = await compile({
      board: "pico",
      source: app(`program.spawn(async () => { ${snippet} });`),
    });
    expect(diagnostics.some((d) => d.code === code)).toBe(true);
  });
});
