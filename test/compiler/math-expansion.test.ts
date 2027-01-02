import { describe, expect, test } from "bun:test";

import { doctor } from "#builder";

import { compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { f32, i32, u32, u8 } from "@0xp/panio/hal";
import { log } from "@0xp/panio/std";
import { Program } from "@0xp/panio/std/core";
`;

async function runApp(body: string): Promise<string> {
  return execute({
    board: "pico",
    source: `${PRELUDE}${body}`,
    harness: "test/compiler/arrays.c",
  });
}

describe("Math constants, functions, and compile-time folding", () => {
  test("evaluates all Math constants at module level and inside expressions", async () => {
    const out = await runApp(`
      const C_E = Math.E;
      const C_LN2 = Math.LN2;
      const C_LN10 = Math.LN10;
      const C_LOG2E = Math.LOG2E;
      const C_LOG10E = Math.LOG10E;
      const C_PI = Math.PI;
      const C_SQRT2 = Math.SQRT2;
      const C_SQRT1_2 = Math.SQRT1_2;
      const program = new Program(board);
      program.spawn(async () => {
        log(
          \`\${C_E.toFixed(4)} \${C_LN2.toFixed(4)} \${C_LN10.toFixed(4)} \${C_LOG2E.toFixed(4)} \`,
        );
        log(
          \`\${C_LOG10E.toFixed(4)} \${C_PI.toFixed(4)} \${C_SQRT2.toFixed(4)} \${C_SQRT1_2.toFixed(4)} \`,
        );
        log(\`\${(Math.E + Math.SQRT2).toFixed(4)}\`);
      });
    `);
    const expected = [
      Math.E.toFixed(4),
      Math.LN2.toFixed(4),
      Math.LN10.toFixed(4),
      Math.LOG2E.toFixed(4),
      Math.LOG10E.toFixed(4),
      Math.PI.toFixed(4),
      Math.SQRT2.toFixed(4),
      Math.SQRT1_2.toFixed(4),
      (Math.E + Math.SQRT2).toFixed(4),
    ].join(" ");
    expect(out).toBe(expected);
  });

  test("executes imul, clz32, and fround at runtime including edge cases", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          zero: 0 as i32,
          one: 1 as i32,
          sixteen: 16 as i32,
          negOne: -1 as i32,
          thousand: 1000 as i32,
          maxI32: 0x7f_ff_ff_ff as i32,
          minI32: -2_147_483_648 as i32,
          allOnes: 0xff_ff_ff_ff as u32,
          highBit: 0x80_00_00_00 as u32,
          frac: 16.9 as f32,
          negFrac: -1.5 as f32,
          five: 5 as i32,
          two: 2 as i32,
          fA: 3.7 as f32,
          fB: 4.9 as f32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        log(
          \`clz:\${Math.clz32(s.zero)}:\${Math.clz32(s.one)}:\${Math.clz32(s.sixteen)}:\${Math.clz32(s.negOne)}:\${Math.clz32(s.highBit)}:\${Math.clz32(s.maxI32)}:\${Math.clz32(s.thousand)}:\${Math.clz32(s.frac)}:\${Math.clz32(s.negFrac)} \`,
        );
        log(
          \`imul:\${Math.imul(s.allOnes, s.five)}:\${Math.imul(s.maxI32, s.two)}:\${Math.imul(s.minI32, s.negOne)}:\${Math.imul(s.fA, s.fB)}:\${Math.imul(s.negOne, s.thousand)} \`,
        );
        const frInt: f32 = Math.fround(s.five);
        const frFloat: f32 = Math.fround(s.negFrac);
        log(\`fround:\${frInt.toFixed(1)}:\${frFloat.toFixed(1)}:\${(Math.fround(s.five) / 2).toFixed(1)}\`);
      });
    `);
    expect(out).toBe(
      "clz:32:31:27:0:0:1:22:27:0 imul:-5:-2:-2147483648:12:-1000 fround:5.0:-1.5:2.5",
    );
  });

  test("executes log2, cbrt, sinh, cosh, tanh, expm1, and log1p at runtime", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          zero: 0 as f32,
          one: 1 as f32,
          negOne: -1 as f32,
          eight: 8 as f32,
          quarter: 0.25 as f32,
          neg27: -27 as f32,
          negHalf: -0.5 as f32,
          negTwo: -2 as f32,
          tiny: 0.00001 as f32,
          none: NaN as f32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        log(
          \`log2:\${Math.log2(s.eight).toFixed(4)}:\${Math.log2(s.one).toFixed(4)}:\${Math.log2(s.quarter).toFixed(4)}:\${Math.log2(s.zero)}:\${Math.log2(s.negOne)} \`,
        );
        log(
          \`cbrt:\${Math.cbrt(s.neg27).toFixed(4)}:\${Math.cbrt(s.zero).toFixed(4)}:\${Math.cbrt(s.eight).toFixed(4)}:\${Math.cbrt(s.none)} \`,
        );
        log(
          \`hyp:\${Math.sinh(s.zero).toFixed(4)}:\${Math.cosh(s.zero).toFixed(4)}:\${Math.tanh(s.zero).toFixed(4)}:\${Math.sinh(s.one).toFixed(4)}:\${Math.cosh(s.one).toFixed(4)}:\${Math.tanh(s.one).toFixed(4)}:\${Math.sinh(s.negOne).toFixed(4)} \`,
        );
        log(
          \`expm1:\${Math.expm1(s.zero).toFixed(4)}:\${Math.expm1(s.one).toFixed(4)}:\${Math.expm1(s.negOne).toFixed(4)}:\${(Math.expm1(s.tiny) * 1_000_000).toFixed(2)} \`,
        );
        log(
          \`log1p:\${Math.log1p(s.zero).toFixed(4)}:\${Math.log1p(s.one).toFixed(4)}:\${Math.log1p(s.negHalf).toFixed(4)}:\${Math.log1p(s.negOne)}:\${Math.log1p(s.negTwo)}:\${(Math.log1p(s.tiny) * 1_000_000).toFixed(2)}\`,
        );
      });
    `);
    const expected = [
      `log2:${Math.log2(8).toFixed(4)}:${Math.log2(1).toFixed(4)}:${Math.log2(0.25).toFixed(4)}:-Infinity:NaN`,
      `cbrt:${Math.cbrt(-27).toFixed(4)}:${Math.cbrt(0).toFixed(4)}:${Math.cbrt(8).toFixed(4)}:NaN`,
      `hyp:${Math.sinh(0).toFixed(4)}:${Math.cosh(0).toFixed(4)}:${Math.tanh(0).toFixed(4)}:${Math.sinh(1).toFixed(4)}:${Math.cosh(1).toFixed(4)}:${Math.tanh(1).toFixed(4)}:${Math.sinh(-1).toFixed(4)}`,
      `expm1:${Math.expm1(0).toFixed(4)}:${Math.expm1(1).toFixed(4)}:${Math.expm1(-1).toFixed(4)}:${(Math.expm1(Math.fround(0.00001)) * 1_000_000).toFixed(2)}`,
      `log1p:${Math.log1p(0).toFixed(4)}:${Math.log1p(1).toFixed(4)}:${Math.log1p(-0.5).toFixed(4)}:-Infinity:NaN:${(Math.log1p(Math.fround(0.00001)) * 1_000_000).toFixed(2)}`,
    ].join(" ");
    expect(out).toBe(expected);
  });

  test("folds pure Math calls at compile time, including array lengths and 0-arg min/max/hypot", async () => {
    const source = `
      const SIZE = Math.ceil(10 / 3);
      const GAIN = Math.sqrt(2);
      const BITS = Math.clz32(16);
      const PROD = Math.imul(0xff_ff_ff_ff, 5);
      const LOG2_8 = Math.log2(8);
      const CUBE = Math.cbrt(-27);
      const HYP = Math.hypot(3, 4);
      const TRIG = Math.round(Math.sin(Math.PI / 2) * 100);
      const EXPM1 = Math.expm1(0);
      const LOG1P = Math.log1p(0);
      const COSH0 = Math.cosh(0);
      const FR = Math.fround(1.5);
      const MIN0 = Math.min();
      const MAX0 = Math.max();
      const HYP0 = Math.hypot();
      const MIN3 = Math.min(9, 2, 7);
      const MAX3 = Math.max(9, 2, 7);

      const program = new Program(board);
      program.spawn(async () => {
        const buf = new Uint8Array(SIZE);
        const list: u8[] = new Array(SIZE).fill(3);
        log(
          \`len:\${buf.length}:\${list.length} gain:\${GAIN.toFixed(4)} bits:\${BITS} prod:\${PROD} \`,
        );
        log(
          \`more:\${LOG2_8}:\${CUBE}:\${HYP}:\${TRIG}:\${EXPM1}:\${LOG1P}:\${COSH0}:\${FR.toFixed(1)} \`,
        );
        log(\`var:\${MIN0}:\${MAX0}:\${HYP0}:\${MIN3}:\${MAX3}\`);
      });
    `;

    const { diagnostics, output } = await compile({ board: "pico", source: `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
    expect(output?.source).not.toContain("panio_clz32");
    expect(output?.source).not.toContain("panio_imul");
    expect(output?.source).not.toContain("cbrtf");
    expect(output?.source).not.toContain("sqrtf");

    const out = await runApp(source);
    expect(out).toBe(
      `len:4:4 gain:${Math.SQRT2.toFixed(4)} bits:27 prod:-5 more:3:-3:5:100:0:0:1:1.5 var:Infinity:-Infinity:0:2:9`,
    );
  });

  test("keeps folded float-returning Math results typed as f32", async () => {
    const out = await runApp(`
      const BIG = Math.pow(10, 9);
      const program = new Program(board, { state: { n: 3 as i32, g: Math.sqrt(16) } });
      program.spawn(async () => {
        const prod = program.state.n * BIG;
        program.state.g = 0.5;
        log(\`\${prod.toFixed(0)}:\${program.state.g}\`);
      });
    `);
    expect(out).toBe("3000000000:0.5");
  });

  test("does not constant-fold Math.random()", async () => {
    const { diagnostics } = await compile({
      board: "pico",
      source: `${PRELUDE}
        const SEED = Math.random();
        const program = new Program(board);
        program.spawn(async () => {
          log(\`\${SEED}\`);
        });
      `,
    });
    expect(diagnostics.some((d) => d.code === "NOT_CONSTANT")).toBe(true);
  });

  test.skipIf(!avr)(
    "compiles all new Math functions and constants cleanly with avr-gcc",
    async () => {
      const source = `${PRELUDE}
      const SIZE = Math.ceil(10 / 3);
      const CONST_SUM =
        Math.E + Math.LN2 + Math.LN10 + Math.LOG2E + Math.LOG10E + Math.SQRT2 + Math.SQRT1_2;
      const program = new Program(board, {
        state: {
          x: 0.5 as f32,
          a: 0x7f_ff_ff_ff as i32,
          b: 5 as i32,
          u: 0xff_ff_ff_ff as u32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const buf = new Uint8Array(SIZE);
        const r1 = Math.fround(s.b);
        const r2 = Math.imul(s.a, s.b);
        const r3 = Math.clz32(s.u);
        const r4 = Math.log2(s.x);
        const r5 = Math.cbrt(s.x);
        const r6 = Math.sinh(s.x);
        const r7 = Math.cosh(s.x);
        const r8 = Math.tanh(s.x);
        const r9 = Math.expm1(s.x);
        const r10 = Math.log1p(s.x);
        log(
          \`\${buf.length} \${CONST_SUM.toFixed(2)} \${r1} \${r2} \${r3} \${r4} \${r5} \${r6} \${r7} \${r8} \${r9} \${r10}\`,
        );
      });
    `;
      const c = await compiledC({ board: "arduino-nano", source }, avr);
      expect(c).toContain("panio_imul");
      expect(c).toContain("panio_clz32");
      expect(c).toContain("panio_log2_f32");
      expect(c).toContain("panio_expm1_f32");
      expect(c).toContain("panio_log1p_f32");
    },
  );
});
