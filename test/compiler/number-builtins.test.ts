import { describe, expect, test } from "bun:test";

import { doctor } from "#builder";

import { compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { bool, f32, i16, i32, i8, u16, u32, u8 } from "@0xp/panio/hal";
import { log } from "@0xp/panio/std";
import { Program } from "@0xp/panio/std/core";
`;

async function runApp(body: string, heapBytes?: number): Promise<string> {
  return execute({
    board: "pico",
    source: `${PRELUDE}${body}`,
    harness: heapBytes === undefined ? "test/compiler/arrays.c" : "test/compiler/array-heap.c",
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

describe("Number constants/predicates, global isNaN/isFinite/Boolean, and Object.is", () => {
  test("evaluates Number static constants at module level and in expressions", async () => {
    const out = await runApp(`
      const C_NAN = Number.NaN;
      const C_PINF = Number.POSITIVE_INFINITY;
      const C_NINF = Number.NEGATIVE_INFINITY;
      const C_MAX = Number.MAX_SAFE_INTEGER;
      const C_MIN = Number.MIN_SAFE_INTEGER;
      const program = new Program(board, { state: { one: 1 as i32 } });
      program.spawn(async () => {
        const s = program.state;
        const maxPlus = C_MAX + s.one;
        const minMinus = C_MIN - s.one;
        log(\`\${C_NAN}:\${C_PINF}:\${C_NINF}:\${C_MAX}:\${C_MIN}:\${maxPlus}:\${minMinus}\`);
      });
    `);
    expect(out).toBe(
      `NaN:Infinity:-Infinity:${Number.MAX_SAFE_INTEGER}:${Number.MIN_SAFE_INTEGER}:9007199254740992:-9007199254740992`,
    );
  });

  test("executes Number.isNaN, isFinite, isInteger, and isSafeInteger across floats, ints, optionals, and non-numbers", async () => {
    const out = await runApp(`
      interface Point {
        x: i32;
        y: i32;
      }
      type Mode = "on" | "off";
      const program = new Program(board, {
        state: {
          nan: Number.NaN,
          pinf: Number.POSITIVE_INFINITY,
          ninf: Number.NEGATIVE_INFINITY,
          pz: 0.0 as f32,
          nz: -0.0 as f32,
          frac: 1.5 as f32,
          nfrac: -1.5 as f32,
          whole: 42.0 as f32,
          nearInt: 8388607.5 as f32,
          pow23: 8388608.0 as f32,
          safeTop: 9007198717870080.0 as f32,
          pow53: 9007199254740992.0 as f32,
          npow53: -9007199254740992.0 as f32,
          huge: 1e30 as f32,
          tiny: 1e-30 as f32,
          n8: 7 as u8,
          s8: -7 as i8,
          n16: 500 as u16,
          s16: -500 as i16,
          n32: 4_000_000_000 as u32,
          s32: -42 as i32,
          step: 1 as i32,
          flag: true as bool,
          idx: 0 as i32,
          oob: 5 as i32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const i33Val = s.n32 - s.step;
        let big = Number.MAX_SAFE_INTEGER;
        const bigSafe = Number.isSafeInteger(big);
        big = big + s.step;
        const bigOver = Number.isSafeInteger(big);
        let small = Number.MIN_SAFE_INTEGER;
        const smallSafe = Number.isSafeInteger(small);
        small = small - s.step;
        const smallUnder = Number.isSafeInteger(small);
        const optBigSafe: number | undefined = s.flag ? Number.MAX_SAFE_INTEGER : undefined;
        const optBigOver: number | undefined = s.flag ? big : undefined;
        const optBigNone: number | undefined = s.flag ? undefined : big;

        const fs: f32[] = [s.nan, s.whole, s.frac];
        const ns: i32[] = [10];
        const pt: Point = { x: 1, y: 2 };
        const mode: Mode = s.flag ? "on" : "off";
        const optF: f32 | undefined = s.flag ? s.nan : undefined;
        const optNone: f32 | undefined = s.flag ? undefined : s.whole;
        const optN: i32 | undefined = s.flag ? s.s32 : undefined;
        const optNNone: i32 | undefined = s.flag ? undefined : s.s32;
        const optStr: string | undefined = s.flag ? "42" : undefined;

        log(
          \`nan:\${Number.isNaN(s.nan)}:\${Number.isNaN(s.pinf)}:\${Number.isNaN(s.pz)}:\${Number.isNaN(s.nz)}:\${Number.isNaN(s.s32)}:\${Number.isNaN(s.n32)}:\${Number.isNaN(big)}:\${Number.isNaN(s.flag)}:\${Number.isNaN(mode)}:\${Number.isNaN(pt)}:\${Number.isNaN(optF)}:\${Number.isNaN(optNone)}:\${Number.isNaN(optN)}:\${Number.isNaN(fs[s.idx])}:\${Number.isNaN(fs[s.oob])}:\${Number.isNaN(optStr)} \`,
        );
        log(
          \`fin:\${Number.isFinite(s.nan)}:\${Number.isFinite(s.pinf)}:\${Number.isFinite(s.ninf)}:\${Number.isFinite(s.pz)}:\${Number.isFinite(s.nz)}:\${Number.isFinite(s.frac)}:\${Number.isFinite(s.huge)}:\${Number.isFinite(s.n8)}:\${Number.isFinite(s.s8)}:\${Number.isFinite(s.n16)}:\${Number.isFinite(s.s16)}:\${Number.isFinite(s.n32)}:\${Number.isFinite(s.s32)}:\${Number.isFinite(i33Val)}:\${Number.isFinite(big)}:\${Number.isFinite(s.flag)}:\${Number.isFinite(mode)}:\${Number.isFinite(pt)}:\${Number.isFinite(optF)}:\${Number.isFinite(optNone)}:\${Number.isFinite(optN)}:\${Number.isFinite(optNNone)}:\${Number.isFinite(fs[1])}:\${Number.isFinite(ns[s.oob])}:\${Number.isFinite(optStr)} \`,
        );
        log(
          \`int:\${Number.isInteger(s.nan)}:\${Number.isInteger(s.pinf)}:\${Number.isInteger(s.ninf)}:\${Number.isInteger(s.pz)}:\${Number.isInteger(s.nz)}:\${Number.isInteger(s.frac)}:\${Number.isInteger(s.nfrac)}:\${Number.isInteger(s.whole)}:\${Number.isInteger(s.nearInt)}:\${Number.isInteger(s.pow23)}:\${Number.isInteger(s.huge)}:\${Number.isInteger(s.tiny)}:\${Number.isInteger(s.s32)}:\${Number.isInteger(big)}:\${Number.isInteger(s.flag)}:\${Number.isInteger(optN)}:\${Number.isInteger(optNNone)}:\${Number.isInteger(fs[1])}:\${Number.isInteger(fs[2])}:\${Number.isInteger(fs[s.oob])} \`,
        );
        log(
          \`safe:\${Number.isSafeInteger(s.nan)}:\${Number.isSafeInteger(s.pinf)}:\${Number.isSafeInteger(s.pz)}:\${Number.isSafeInteger(s.nz)}:\${Number.isSafeInteger(s.frac)}:\${Number.isSafeInteger(s.whole)}:\${Number.isSafeInteger(s.safeTop)}:\${Number.isSafeInteger(s.pow53)}:\${Number.isSafeInteger(s.npow53)}:\${Number.isSafeInteger(s.huge)}:\${Number.isSafeInteger(s.n32)}:\${Number.isSafeInteger(s.s32)}:\${Number.isSafeInteger(i33Val)}:\${bigSafe}:\${bigOver}:\${smallSafe}:\${smallUnder}:\${Number.isSafeInteger(s.flag)}:\${Number.isSafeInteger(optN)}:\${Number.isSafeInteger(optNNone)}:\${Number.isSafeInteger(optBigSafe)}:\${Number.isSafeInteger(optBigOver)}:\${Number.isSafeInteger(optBigNone)}\`,
        );
      });
    `);
    expect(out).toBe(
      [
        "nan:true:false:false:false:false:false:false:false:false:false:true:false:false:true:false:false",
        "fin:false:false:false:true:true:true:true:true:true:true:true:true:true:true:true:false:false:false:false:false:true:false:true:false:false",
        "int:false:false:false:true:true:false:false:true:false:true:true:false:true:true:false:true:false:true:false:false",
        "safe:false:false:true:true:false:true:true:false:false:false:true:true:true:true:false:true:false:false:true:false:true:false:false",
      ].join(" "),
    );
  });

  test("executes global isNaN and isFinite including undefined vs Number.isNaN/isFinite", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          nan: Number.NaN,
          pinf: Number.POSITIVE_INFINITY,
          ninf: Number.NEGATIVE_INFINITY,
          ok: 3.5 as f32,
          n: 7 as i32,
          flag: true as bool,
          idx: 0 as i32,
          oob: 5 as i32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const fs: f32[] = [s.nan, s.ok];
        const ns: i32[] = [42];
        const optFSome: f32 | undefined = s.flag ? s.ok : undefined;
        const optFNone: f32 | undefined = s.flag ? undefined : s.ok;
        const optFNan: f32 | undefined = s.flag ? s.nan : undefined;
        const optNSome: i32 | undefined = s.flag ? s.n : undefined;
        const optNNone: i32 | undefined = s.flag ? undefined : s.n;
        log(
          \`gNaN:\${isNaN(s.nan)}:\${isNaN(s.pinf)}:\${isNaN(s.ok)}:\${isNaN(s.n)}:\${isNaN(undefined as unknown as number)}:\${isNaN(optFSome!)}:\${isNaN(optFNone!)}:\${isNaN(optFNan!)}:\${isNaN(optNSome!)}:\${isNaN(optNNone!)}:\${isNaN(fs[s.idx]!)}:\${isNaN(fs[s.oob]!)}:\${isNaN(ns[s.idx]!)}:\${isNaN(ns[s.oob]!)} \`,
        );
        log(
          \`gFin:\${isFinite(s.nan)}:\${isFinite(s.pinf)}:\${isFinite(s.ninf)}:\${isFinite(s.ok)}:\${isFinite(s.n)}:\${isFinite(undefined as unknown as number)}:\${isFinite(optFSome!)}:\${isFinite(optFNone!)}:\${isFinite(optFNan!)}:\${isFinite(optNSome!)}:\${isFinite(optNNone!)}:\${isFinite(fs[1]!)}:\${isFinite(fs[s.oob]!)}:\${isFinite(ns[s.idx]!)}:\${isFinite(ns[s.oob]!)}\`,
        );
      });
    `);
    expect(out).toBe(
      "gNaN:true:false:false:false:true:false:true:true:false:true:true:true:false:true gFin:false:false:false:true:true:false:true:false:false:true:false:true:false:true:false",
    );
  });

  test("executes Boolean() on numbers, booleans, strings, optionals, structs, and heap strings without leaks", async () => {
    const out = await runApp(
      `
      interface Box {
        v: i32;
      }
      type Tag = "" | "ok";
      const program = new Program(board, {
        state: {
          zero: 0 as i32,
          one: 1 as i32,
          neg: -5 as i32,
          pz: 0.0 as f32,
          nz: -0.0 as f32,
          nan: Number.NaN,
          inf: Number.POSITIVE_INFINITY,
          frac: 0.25 as f32,
          t: true as bool,
          f: false as bool,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const emptyTag: Tag = s.f ? "ok" : "";
        const okTag: Tag = s.t ? "ok" : "";
        const dynNonEmpty = \`n=\${s.one}\`;
        const dynEmpty = s.t ? \`\${emptyTag}\` : \`x\${s.one}\`;
        const box: Box = { v: 0 };
        const optBoxSome: Box | undefined = s.t ? box : undefined;
        const optBoxNone: Box | undefined = s.f ? box : undefined;
        const optNumZero: i32 | undefined = s.t ? s.zero : undefined;
        const optNumOne: i32 | undefined = s.t ? s.one : undefined;
        const optNumNone: i32 | undefined = s.f ? s.one : undefined;
        const optNan: f32 | undefined = s.t ? s.nan : undefined;
        const optStrEmpty: string | undefined = s.t ? dynEmpty : undefined;
        const optStrSome: string | undefined = s.t ? dynNonEmpty : undefined;
        log(
          \`num:\${Boolean()}:\${Boolean(s.zero)}:\${Boolean(s.one)}:\${Boolean(s.neg)}:\${Boolean(s.pz)}:\${Boolean(s.nz)}:\${Boolean(s.nan)}:\${Boolean(s.inf)}:\${Boolean(s.frac)}:\${Boolean(s.t)}:\${Boolean(s.f)} \`,
        );
        log(
          \`str:\${Boolean(emptyTag)}:\${Boolean(okTag)}:\${Boolean(dynNonEmpty)}:\${Boolean(dynEmpty)}:\${Boolean(\`hi-\${s.one}\`)}:\${Boolean(\`\${emptyTag}\`)} \`,
        );
        log(
          \`opt:\${Boolean(box)}:\${Boolean(optBoxSome)}:\${Boolean(optBoxNone)}:\${Boolean(optNumZero)}:\${Boolean(optNumOne)}:\${Boolean(optNumNone)}:\${Boolean(optNan)}:\${Boolean(optStrEmpty)}:\${Boolean(optStrSome)}:\${Boolean(undefined)}\`,
        );
      });
    `,
      2048,
    );
    expect(out).toBe(
      "num:false:false:true:true:false:false:false:true:true:true:false str:false:true:true:false:true:false opt:true:true:false:false:true:false:false:false:true:false",
    );
  });

  test("executes Object.is() across numbers, -0/+0, NaN, booleans, strings, optionals, and heap strings without leaks", async () => {
    const out = await runApp(
      `
      type Mode = "a" | "b";
      const program = new Program(board, {
        state: {
          nan1: Number.NaN,
          nan2: Number.NaN,
          pz: 0.0 as f32,
          nz: -0.0 as f32,
          pinf: Number.POSITIVE_INFINITY,
          ninf: Number.NEGATIVE_INFINITY,
          half: 0.5 as f32,
          zero: 0 as i32,
          five: 5 as i32,
          negOne: -1 as i32,
          maxU: 0xff_ff_ff_ff as u32,
          t: true as bool,
          f: false as bool,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const m1: Mode = s.t ? "a" : "b";
        const m2: Mode = s.t ? "a" : "b";
        const m3: Mode = s.f ? "a" : "b";
        const h1 = \`v-\${s.five}\`;
        const h2 = \`v-\${s.five}\`;
        const h3 = \`v-\${s.zero}\`;
        const optNan: f32 | undefined = s.t ? s.nan1 : undefined;
        const optNz: f32 | undefined = s.t ? s.nz : undefined;
        const optNoneA: f32 | undefined = s.f ? s.half : undefined;
        const optNoneB: f32 | undefined = s.f ? s.half : undefined;
        const optFive: i32 | undefined = s.t ? s.five : undefined;
        let bigA = Number.MAX_SAFE_INTEGER;
        bigA = bigA + s.zero;
        let bigB = Number.MAX_SAFE_INTEGER;
        bigB = bigB + s.five;

        log(
          \`f:\${Object.is(s.nan1, s.nan2)}:\${Object.is(s.nan1, s.half)}:\${Object.is(s.pz, s.nz)}:\${Object.is(s.nz, s.nz)}:\${Object.is(s.pz, s.pz)}:\${Object.is(s.pinf, s.pinf)}:\${Object.is(s.pinf, s.ninf)}:\${Object.is(s.zero, -0)}:\${Object.is(s.zero, 0)}:\${Object.is(s.five, 5.0 as f32)} \`,
        );
        log(
          \`i:\${Object.is(s.five, 5)}:\${Object.is(s.negOne, s.maxU)}:\${Object.is(bigA, Number.MAX_SAFE_INTEGER)}:\${Object.is(bigA, bigB)}:\${Object.is(s.t, true)}:\${Object.is(s.t, s.f)}:\${Object.is(s.zero, s.f)}:\${Object.is(s.five, h1)} \`,
        );
        log(
          \`s:\${Object.is(m1, m2)}:\${Object.is(m1, m3)}:\${Object.is(m1, "a")}:\${Object.is(h1, h2)}:\${Object.is(h1, h3)}:\${Object.is(h1, "v-5")}:\${Object.is(\`x\${s.five}\`, \`x\${s.five}\`)} \`,
        );
        log(
          \`o:\${Object.is(optNan, Number.NaN)}:\${Object.is(optNz, 0)}:\${Object.is(optNz, -0)}:\${Object.is(optNoneA, optNoneB)}:\${Object.is(optNoneA, undefined)}:\${Object.is(undefined, optNoneA)}:\${Object.is(optFive, undefined)}:\${Object.is(optFive, s.five)}:\${Object.is(optNoneA, s.half)}\`,
        );
      });
    `,
      2048,
    );
    expect(out).toBe(
      [
        "f:true:false:false:true:true:true:false:false:true:true",
        "i:true:false:true:false:true:false:false:false",
        "s:true:false:true:true:false:true:true",
        "o:true:false:true:true:true:true:false:true:false",
      ].join(" "),
    );
  });

  test("evaluates impure arguments exactly once across all predicates, Boolean, and Object.is", async () => {
    const out = await runApp(`
      interface Item {
        id: i32;
      }
      const program = new Program(board, { state: { calls: 0 as i32 } });
      function nextI32(): i32 {
        program.state.calls += 1;
        return program.state.calls;
      }
      function nextF32(): f32 {
        program.state.calls += 1;
        return Number.NaN;
      }
      function nextOptF32(): f32 | undefined {
        program.state.calls += 1;
        return program.state.calls % 2 === 0 ? Number.NaN : undefined;
      }
      function nextOptI32(): i32 | undefined {
        program.state.calls += 1;
        return program.state.calls;
      }
      function nextItem(): Item {
        program.state.calls += 1;
        return { id: program.state.calls };
      }
      program.spawn(async () => {
        const a = Number.isNaN(nextI32());
        const b = Number.isNaN(nextF32());
        const c = Number.isFinite(nextI32());
        const d = Number.isInteger(nextF32());
        const e = Number.isSafeInteger(nextItem());
        const f = isNaN(nextI32());
        const g = isFinite(nextF32());
        const h = Boolean(nextF32());
        const i = Boolean(nextItem());
        const j = Object.is(nextF32(), Number.NaN);
        const k = Object.is(nextOptF32(), Number.NaN);
        const l = Object.is(nextOptF32(), Number.NaN);
        const m = Object.is(nextOptI32(), undefined);
        const n = Number.isNaN(nextOptI32());
        log(
          \`\${a}:\${b}:\${c}:\${d}:\${e}:\${f}:\${g}:\${h}:\${i}:\${j}:\${k}:\${l}:\${m}:\${n}:calls=\${program.state.calls}\`,
        );
      });
    `);
    expect(out).toBe(
      "false:true:true:false:false:false:false:false:true:true:false:true:false:false:calls=14",
    );
  });

  test("folds pure Number predicates, global isNaN/isFinite/Boolean, and Object.is at compile time", async () => {
    const source = `
      const F1 = Number.isNaN(Number.NaN);
      const F2 = Number.isNaN(42);
      const F3 = Number.isNaN("NaN");
      const F4 = Number.isNaN(undefined);
      const F5 = Number.isFinite(100);
      const F6 = Number.isFinite(Number.POSITIVE_INFINITY);
      const F7 = Number.isInteger(4.0);
      const F8 = Number.isInteger(4.5);
      const F9 = Number.isSafeInteger(Number.MAX_SAFE_INTEGER);
      const F10 = Number.isSafeInteger(Number.MAX_SAFE_INTEGER + 1);
      const F11 = isNaN(Number.NaN);
      const F12 = isNaN(undefined as unknown as number);
      const F13 = isFinite(Number.NEGATIVE_INFINITY);
      const F14 = Boolean();
      const F15 = Boolean(0);
      const F16 = Boolean(NaN);
      const F17 = Boolean("");
      const F18 = Boolean("0");
      const F19 = Boolean(undefined);
      const F20 = Object.is(Number.NaN, NaN);
      const F21 = Object.is(0, -0);
      const F22 = Object.is(-0, -0);
      const F23 = Object.is(undefined, undefined);
      const F24 = Object.is("hi", "hi");
      const F25 = Object.is(0, false);

      const program = new Program(board);
      program.spawn(async () => {
        log(
          \`\${F1}:\${F2}:\${F3}:\${F4}:\${F5}:\${F6}:\${F7}:\${F8}:\${F9}:\${F10}:\${F11}:\${F12}:\${F13}:\${F14}:\${F15}:\${F16}:\${F17}:\${F18}:\${F19}:\${F20}:\${F21}:\${F22}:\${F23}:\${F24}:\${F25}\`,
        );
      });
    `;

    const { diagnostics, output } = await compile({ board: "pico", source: `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
    expect(output?.source).not.toContain("panio_is_nan_f32");
    expect(output?.source).not.toContain("panio_is_finite_f32");
    expect(output?.source).not.toContain("panio_is_integer_f32");
    expect(output?.source).not.toContain("panio_is_safe_f32");
    expect(output?.source).not.toContain("panio_is_safe_i64");
    expect(output?.source).not.toContain("panio_f32_same");

    const out = await runApp(source);
    expect(out).toBe(
      "true:false:false:false:true:false:true:false:true:false:true:true:false:false:false:false:false:true:false:true:false:true:true:true:false",
    );
  });

  test("handles array truthiness/predicates with heap and runtime -0 / mixed int-f32 Object.is", async () => {
    const out = await runApp(
      `
      const TABLE: readonly i32[] = [1, 2];
      const program = new Program(board, { state: { k: 1 as i32, z: 0 as f32, calls: 0 as i32 } });
      function bump(): i32 {
        program.state.calls += 1;
        return program.state.calls;
      }
      program.spawn(async () => {
        const xs = [program.state.k, 2];
        let heapArr: i32[] = [1];
        heapArr = program.state.k > 0 ? [program.state.k, 2, 3] : heapArr;
        const a = xs ? 1 : 0;
        const b = !xs;
        const c = Boolean(xs) && Boolean([1]) && Boolean(TABLE) && Boolean(heapArr);
        const d = Boolean([bump()]);
        const e =
          Number.isNaN(xs) ||
          Number.isFinite([bump()]) ||
          Number.isInteger(heapArr) ||
          Object.is(xs, undefined);
        const nz = -program.state.z;
        const f = Object.is(nz, -0);
        const g = Object.is(nz, 0);
        const exact: i32 = program.state.k === 1 ? 16_777_217 : 0;
        const rounded: f32 = program.state.k === 1 ? 16_777_216 : 0;
        const h = Object.is(exact, rounded);
        const same: i32 = program.state.k === 1 ? 16_777_216 : 0;
        const i = Object.is(same, rounded);
        log(\`\${a}:\${b}:\${c}:\${d}:\${e}:\${f}:\${g}:\${h}:\${i}:calls=\${program.state.calls}\`);
      });
    `,
      2048,
    );
    expect(out).toBe("1:false:true:true:false:true:false:false:true:calls=2");
  });

  test.each([
    [
      "Number.EPSILON",
      `const program = new Program(board);
      program.spawn(async () => { log(\`\${Number.EPSILON}\`); });`,
      "UNSUPPORTED",
      "Number.EPSILON",
    ],
    [
      "Number.MAX_VALUE",
      `const program = new Program(board);
      program.spawn(async () => { log(\`\${Number.MAX_VALUE}\`); });`,
      "UNSUPPORTED",
      "Number.MAX_VALUE",
    ],
    [
      "Number.MIN_VALUE",
      `const program = new Program(board);
      program.spawn(async () => { log(\`\${Number.MIN_VALUE}\`); });`,
      "UNSUPPORTED",
      "Number.MIN_VALUE",
    ],
    [
      "global isNaN on runtime string",
      `const program = new Program(board, { state: { s: "123" } });
      program.spawn(async () => { log(\`\${isNaN(program.state.s as unknown as number)}\`); });`,
      "UNSUPPORTED",
      "`isNaN` only accepts numbers",
    ],
    [
      "global isNaN on constant string",
      `const program = new Program(board);
      program.spawn(async () => { log(\`\${isNaN("123" as unknown as number)}\`); });`,
      "UNSUPPORTED",
      "`isNaN` only accepts numbers",
    ],
    [
      "global isFinite on struct",
      `interface P { x: i32; }
      const program = new Program(board);
      program.spawn(async () => {
        const p: P = { x: 1 };
        log(\`\${isFinite(p as unknown as number)}\`);
      });`,
      "UNSUPPORTED",
      "`isFinite` only accepts numbers",
    ],
    [
      "Object.is on structs",
      `interface P { x: i32; }
      const program = new Program(board);
      program.spawn(async () => {
        const a: P = { x: 1 };
        const b: P = { x: 1 };
        log(\`\${Object.is(a, b)}\`);
      });`,
      "UNSUPPORTED",
      "object identity",
    ],
    [
      "Object.is on static arrays",
      `const program = new Program(board);
      program.spawn(async () => {
        const xs: i32[] = [1, 2];
        log(\`\${Object.is(xs, xs)}\`);
      });`,
      "UNSUPPORTED",
      "object identity",
    ],
    [
      "Object.is on heap arrays",
      `const program = new Program(board);
      program.spawn(async () => {
        let xs: i32[] = [1, 2];
        xs = [3, 4];
        log(\`\${Object.is(xs, xs)}\`);
      });`,
      "UNSUPPORTED",
      "object identity",
    ],
    [
      "Object.is with ambiguous operand order",
      `const program = new Program(board, { state: { n: 0 as i32 } });
      function inc(): i32 { program.state.n += 1; return program.state.n; }
      program.spawn(async () => { log(\`\${Object.is(inc(), inc())}\`); });`,
      "EVALUATION_ORDER",
      "order",
    ],
  ])("rejects %s", async (_, body, code, snippet) => {
    const { diagnostics } = await compile({
      board: "pico",
      source: `${PRELUDE}${body}`,
      heapBytes: 1024,
    });
    expect(diagnostics.some((d) => d.code === code && d.message.includes(snippet))).toBe(true);
  });

  test.skipIf(!avr)(
    "compiles Number predicates, global isNaN/isFinite/Boolean, and Object.is cleanly with avr-gcc",
    async () => {
      const source = `${PRELUDE}
        const program = new Program(board, {
          state: { x: 1.5 as f32, y: Number.NaN, n: 42 as i32, flag: true as bool },
        });
        program.spawn(async () => {
          const s = program.state;
          let big = Number.MAX_SAFE_INTEGER;
          big = big + s.n;
          const a = Number.isNaN(s.y);
          const b = Number.isFinite(s.x);
          const c = Number.isInteger(s.x);
          const d = Number.isSafeInteger(s.x);
          const e = Number.isSafeInteger(big);
          const f = isNaN(s.y);
          const g = isFinite(s.x);
          const h = Boolean(s.x) && Boolean(s.n) && Boolean(s.flag);
          const i = Object.is(s.x, s.y) || Object.is(s.x, -0) || Object.is(s.n, 42);
          log(\`\${a} \${b} \${c} \${d} \${e} \${f} \${g} \${h} \${i}\`);
        });
      `;
      const c = await compiledC({ board: "arduino-nano", source }, avr);
      expect(c).toContain("panio_is_nan_f32");
      expect(c).toContain("panio_is_finite_f32");
      expect(c).toContain("panio_is_integer_f32");
      expect(c).toContain("panio_is_safe_f32");
      expect(c).toContain("panio_is_safe_i64");
      expect(c).toContain("panio_f32_same");
    },
  );
});
