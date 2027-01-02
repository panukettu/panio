import { describe, expect, test } from "bun:test";

import { doctor } from "#builder";

import { compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { bool, f32, i32, u8 } from "@0xp/panio/hal";
import { Program, log, ms, sleep } from "@0xp/panio/std";
import { ok, type Result } from "@0xp/panio/hal";
`;

async function runApp(body: string, heapBytes?: number): Promise<string> {
  return execute({
    board: "pico",
    source: `${PRELUDE}${body}`,
    harness: heapBytes === undefined ? "test/compiler/arrays.c" : "test/compiler/array-heap.c",
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

describe("Array.prototype.copyWithin and Array.isArray", () => {
  test("executes copyWithin on T[] and TypedArrays across overlaps, negatives, optional/omitted args, no-ops, chaining, and shift", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          flag: true as bool,
          off: false as bool,
          step: 0 as i32,
          min32: -2_147_483_648 as i32,
          max32: 2_147_483_647 as i32,
        },
      });
      function nextVal(v: i32): i32 {
        program.state.step = program.state.step * 10 + v;
        return v;
      }
      program.spawn(async () => {
        const s = program.state;

        const nonOverlap: i32[] = [1, 2, 3, 4, 5];
        nonOverlap.copyWithin(0, 3);

        const fwd: i32[] = [10, 20, 30, 40, 50];
        fwd.copyWithin(1, 0, 3);

        const bwd: i32[] = [10, 20, 30, 40, 50];
        bwd.copyWithin(0, 1, 4);

        const neg: i32[] = [1, 2, 3, 4, 5];
        neg.copyWithin(-2, -3, -1);

        const clamped: i32[] = [1, 2, 3, 4];
        clamped.copyWithin(s.min32, -100, s.max32);
        clamped.copyWithin(1, s.min32, 2);

        const optPresent: i32 | undefined = s.flag ? 3 : undefined;
        const optMissing: i32 | undefined = s.off ? 1 : undefined;
        const withOpt: i32[] = [1, 2, 3, 4, 5];
        withOpt.copyWithin(optMissing ?? 0, 2, optPresent);
        withOpt.copyWithin(1, 3, optMissing);
        withOpt.copyWithin(0, 3, undefined);

        const noopEmpty: i32[] = [];
        noopEmpty.copyWithin(0, 0);
        const noopRange: i32[] = [7, 8, 9];
        noopRange.copyWithin(0, 2, 1);
        noopRange.copyWithin(5, 0, 2);
        noopRange.copyWithin(1, 1, 3);

        const chained: i32[] = [1, 2, 3, 4];
        const alias = chained.copyWithin(0, 2).reverse();

        const order: i32[] = [1, 2, 3, 4, 5];
        order.copyWithin(nextVal(1), nextVal(2), nextVal(4));

        const mutArg: i32[] = [10, 20, 30];
        if (mutArg.length < 4) mutArg.copyWithin(0, mutArg.push(40) - 2);

        const shifted: i32[] = [1, 2, 3, 4, 5];
        shifted.shift();
        shifted.copyWithin(0, 2);

        const u8 = new Uint8Array([1, 2, 3, 4, 5]);
        u8.copyWithin(1, 0, 3);
        const i32a = new Int32Array([-10, 20, -30, 40, -50]);
        i32a.copyWithin(0, 2, 5);
        const f32a = new Float32Array([1.5, 2.5, 3.5, 4.5]);
        f32a.copyWithin(-2, 0, 2);

        log(
          \`no=\${nonOverlap.join(",")} fwd=\${fwd.join(",")} bwd=\${bwd.join(",")} neg=\${neg.join(",")} cl=\${clamped.join(",")} opt=\${withOpt.join(",")} noop=\${noopEmpty.length}:\${noopRange.join(",")} ch=\${alias.join(",")} ord=\${order.join(",")}@\${s.step} mut=\${mutArg.join(",")} sh=\${shifted.join(",")} u8=\${u8.join(",")} i32=\${i32a.join(",")} f32=\${f32a.join(",")}\`,
        );
      });
    `);
    expect(out).toBe(
      "no=4,5,3,4,5 fwd=10,10,20,30,50 bwd=20,30,40,40,50 neg=1,2,3,3,4 cl=1,1,2,4 opt=4,5,5,4,5 noop=0:7,8,9 ch=4,3,4,3 ord=1,3,4,4,5@124 mut=30,40,30,40 sh=4,5,4,5 u8=1,1,2,3,5 i32=-30,40,-50,40,-50 f32=1.5,2.5,1.5,2.5",
    );
  });

  test("fires program.watch only when copyWithin actually moves elements", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          xs: [1, 2, 3, 4] as i32[],
          fires: 0 as i32,
        },
      });
      function shiftViaHelper(arr: i32[]): void {
        arr.copyWithin(0, 2);
      }
      program.watch("xs", (xs) => {
        program.state.fires += 1;
        log(\`w\${program.state.fires}=\${xs.join(",")} \`);
      });
      program.spawn(async () => {
        const { xs } = program.state;
        xs.copyWithin(1, 1, 3);
        xs.copyWithin(0, 3, 2);
        xs.copyWithin(4, 0, 2);
        await sleep(ms(5));
        log(\`after-noop=\${program.state.fires} \`);
        xs.copyWithin(1, 0, 3);
        await sleep(ms(5));
        shiftViaHelper(xs);
        await sleep(ms(5));
        log(\`done=\${program.state.fires}\`);
      });
    `);
    expect(out).toBe("after-noop=0 w1=1,1,2,3 w2=2,3,2,3 done=2");
  });

  test("executes copyWithin on heap strings, nested arrays, and managed structs without leaks or UAF", async () => {
    const out = await runApp(
      `
      interface Entry {
        label: string;
        nums: i32[];
      }
      const program = new Program(board, { state: { k: 1 as i32 } });
      program.spawn(async () => {
        const k = program.state.k;

        const strs: string[] = [\`s0-\${k}\`, \`s1-\${k}\`, \`s2-\${k}\`, \`s3-\${k}\`];
        strs.copyWithin(1, 0, 3);
        const fwdStr = strs.join(",");
        strs.copyWithin(0, 1, 4);
        const bwdStr = strs.join(",");
        strs.copyWithin(2, 2, 4);

        const emptyHeap: string[] = [];
        if (k < 0) emptyHeap.push(\`x-\${k}\`);
        emptyHeap.copyWithin(0, 0);

        const rows: i32[][] = [[1], [2], [3], [4]];
        rows.copyWithin(1, 0, 3);
        rows[0]!.push(10);
        const rFwd = \`\${rows[0]!.join(".")}|\${rows[1]!.join(".")}|\${rows[2]!.join(".")}|\${rows[3]!.join(".")}\`;
        rows.copyWithin(0, 1, 4);
        const rBwd = \`\${rows[0]!.join(".")}|\${rows[1]!.join(".")}|\${rows[2]!.join(".")}|\${rows[3]!.join(".")}\`;

        const entries: Entry[] = [
          { label: \`a\${k}\`, nums: [1] },
          { label: \`b\${k}\`, nums: [2] },
          { label: \`c\${k}\`, nums: [3] },
        ];
        entries.copyWithin(1, 0, 2);
        const eFwd = \`\${entries[0]!.label}:\${entries[1]!.label}:\${entries[2]!.label}\`;
        entries.copyWithin(0, 1, 3);
        const eBwd = \`\${entries[0]!.label}:\${entries[1]!.label}:\${entries[2]!.label}\`;

        log(\`str=\${fwdStr}/\${bwdStr} empty=\${emptyHeap.length} rows=\${rFwd}/\${rBwd} ent=\${eFwd}/\${eBwd}\`);
      });
    `,
      8192,
    );
    expect(out).toBe(
      "str=s0-1,s0-1,s1-1,s2-1/s0-1,s1-1,s2-1,s2-1 empty=0 rows=1.10|1.10|2|3/1.10|2|3|3 ent=a1:a1:b1/a1:b1:b1",
    );
  });

  test("executes Array.isArray across arrays, tuples, readonly, all TypedArrays, optionals, primitives, structs, unions, and impure calls", async () => {
    const out = await runApp(
      `
      interface Box {
        id: i32;
        items?: i32[];
        bytes?: Uint8Array;
      }
      type Choice = { kind: "a"; v: i32 } | { kind: "b"; s: string };
      const RO_ARR: readonly i32[] = [1, 2];
      const CONST_TUP = [3, 4] as const;

      const program = new Program(board, {
        state: {
          flag: true as bool,
          off: false as bool,
          n: 7 as i32,
          f: 1.5 as f32,
          calls: 0 as i32,
          stateArr: [10, 20] as i32[],
          stateU8: new Uint8Array([1, 2]),
        },
      });
      function checkParam(xs: i32[], u: Uint8Array): string {
        return \`\${Array.isArray(xs)}:\${Array.isArray(u)}\`;
      }
      function makeArr(): i32[] {
        program.state.calls += 1;
        return [program.state.calls];
      }
      function makeU8(): Uint8Array {
        program.state.calls += 1;
        return new Uint8Array([1, 2]);
      }
      function maybeArr(present: bool): i32[] | undefined {
        program.state.calls += 1;
        return present ? [1, 2] : undefined;
      }
      function maybeU8(present: bool): Uint8Array | undefined {
        program.state.calls += 1;
        return present ? new Uint8Array([1]) : undefined;
      }
      function bump(): i32 {
        program.state.calls += 1;
        return program.state.calls;
      }
      function makeBox(): Box {
        program.state.calls += 1;
        return { id: program.state.calls };
      }

      program.spawn(async () => {
        const s = program.state;
        const plain: i32[] = [1, 2];
        const tup: [i32, i32] = [5, 6];
        const filled = new Array<i32>(2).fill(0);
        let heapArr: i32[] = [1];
        heapArr = s.flag ? [s.n, 2] : heapArr;
        const staticNoHeader: i32[] = [s.n, 2];

        const tI8 = new Int8Array(2);
        const tU8 = new Uint8Array([1, 2]);
        const tI16 = new Int16Array(2);
        const tU16 = new Uint16Array(2);
        const tI32 = new Int32Array([1, 2]);
        const tU32 = new Uint32Array(2);
        const tF32 = new Float32Array([1.5]);

        const optArrSome: i32[] | undefined = s.flag ? [1, 2] : undefined;
        const optArrNone: i32[] | undefined = s.off ? [1, 2] : undefined;
        const optU8Some: Uint8Array | undefined = s.flag ? new Uint8Array([1]) : undefined;
        const optU8None: Uint8Array | undefined = s.off ? new Uint8Array([1]) : undefined;

        const rows: i32[][] = [[1]];
        const bufs: Uint8Array[] = [new Uint8Array([1])];
        const idx0: i32 = s.flag ? 0 : 1;
        const idxOob: i32 = s.flag ? 5 : 0;

        const boxWith: Box = { id: 1, items: [1], bytes: new Uint8Array([1]) };
        const boxEmpty: Box = { id: 2 };
        const ch: Choice = s.flag ? { kind: "a", v: 1 } : { kind: "b", s: "x" };
        const res: Result<i32, string> = ok(5);
        const dynStr = \`n=\${s.n}\`;

        let narrowed = false;
        if (optArrSome !== undefined) {
          narrowed = Array.isArray(optArrSome);
        }

        const arrs = \`\${Array.isArray([])}:\${Array.isArray(plain)}:\${Array.isArray(tup)}:\${Array.isArray(RO_ARR)}:\${Array.isArray(CONST_TUP)}:\${Array.isArray(filled)}:\${Array.isArray(heapArr)}:\${Array.isArray(staticNoHeader)}:\${Array.isArray(s.stateArr)}:\${checkParam(plain, tU8)}\`;
        const typed = \`\${Array.isArray(tI8)}:\${Array.isArray(tU8)}:\${Array.isArray(tI16)}:\${Array.isArray(tU16)}:\${Array.isArray(tI32)}:\${Array.isArray(tU32)}:\${Array.isArray(tF32)}:\${Array.isArray(new Uint8Array(2))}:\${Array.isArray(new Uint8Array([1, 2]))}:\${Array.isArray(s.stateU8)}\`;
        const opts = \`\${Array.isArray(optArrSome)}:\${Array.isArray(optArrNone)}:\${narrowed}:\${Array.isArray(optU8Some)}:\${Array.isArray(optU8None)}:\${Array.isArray(rows[idx0])}:\${Array.isArray(rows[idxOob])}:\${Array.isArray(rows[idxOob]!)}:\${Array.isArray(bufs[idx0])}:\${Array.isArray(boxWith.items)}:\${Array.isArray(boxEmpty.items)}:\${Array.isArray(boxWith.bytes)}\`;
        const prims = \`\${Array.isArray(s.n)}:\${Array.isArray(s.f)}:\${Array.isArray(s.flag)}:\${Array.isArray(dynStr)}:\${Array.isArray(undefined)}:\${Array.isArray(boxWith)}:\${Array.isArray(ch)}:\${Array.isArray(res)}:\${Array.isArray(s.flag ? [1] : undefined)}:\${Array.isArray(s.off ? [1] : undefined)}:\${Array.isArray(s.flag ? [1] : new Uint8Array(1))}:\${Array.isArray(s.off ? [1] : new Uint8Array(1))}:\${Array.isArray(s.flag ? [1] : 42)}:\${Array.isArray(s.off ? [1] : 42)}\`;
        const impure = \`\${Array.isArray(makeArr())}:\${Array.isArray(makeU8())}:\${Array.isArray(maybeArr(true))}:\${Array.isArray(maybeArr(false))}:\${Array.isArray(maybeU8(true))}:\${Array.isArray([bump()])}:\${Array.isArray(new Uint8Array([bump()]))}:\${Array.isArray(bump())}:\${Array.isArray(makeBox())}:\${Array.isArray(plain.copyWithin(0, 1))}:\${Array.isArray(tU8.copyWithin(0, 1))}:calls=\${s.calls}\`;

        log(\`a=\${arrs} t=\${typed} o=\${opts} p=\${prims} i=\${impure}\`);
      });
    `,
      8192,
    );
    expect(out).toBe(
      [
        "a=true:true:true:true:true:true:true:true:true:true:false",
        "t=false:false:false:false:false:false:false:false:false:false",
        "o=true:false:true:false:false:true:false:false:false:true:false:false",
        "p=false:false:false:false:false:false:false:false:true:false:true:false:true:false",
        "i=true:false:true:false:false:true:false:false:false:true:false:calls=9",
      ].join(" "),
    );
  });

  test("folds pure Array.isArray calls at compile time and handles static arrays under heap without invalid C", async () => {
    const source = `
      const C1 = Array.isArray([]);
      const C2 = Array.isArray([1, 2]);
      const C3 = Array.isArray(new Uint8Array(2));
      const C4 = Array.isArray(new Uint8Array([1, 2]));
      const C5 = Array.isArray(42);
      const C6 = Array.isArray("hi");
      const C7 = Array.isArray(undefined);
      const C8 = Array.isArray({ a: 1 });
      const A: readonly i32[] = [1, 2];
      const U = new Float32Array([1.5]);
      const C9 = Array.isArray(A);
      const C10 = Array.isArray(U);
      const program = new Program(board);
      program.spawn(async () => {
        log(\`\${C1}:\${C2}:\${C3}:\${C4}:\${C5}:\${C6}:\${C7}:\${C8}:\${C9}:\${C10}\`);
      });
    `;

    const { diagnostics, output } = await compile({
      board: "pico",
      source: `${PRELUDE}${source}`,
      heapBytes: 1024,
    });
    expect(diagnostics).toEqual([]);
    expect(output?.source).not.toContain("panio_arr_");

    const out = await execute({
      board: "pico",
      source: `${PRELUDE}${source}`,
      harness: "test/compiler/arrays.c",
      heapBytes: 1024,
    });
    expect(out).toBe("true:true:false:false:false:false:false:false:true:false");
  });

  test.each([
    [
      "readonly array variable",
      `const program = new Program(board);
      program.spawn(async () => {
        const xs: readonly i32[] = [1, 2, 3];
        (xs as i32[]).copyWithin(0, 1);
      });`,
      "UNSUPPORTED",
      "readonly",
    ],
    [
      "as const array",
      `const program = new Program(board);
      program.spawn(async () => {
        const xs = [1, 2, 3] as const;
        (xs as unknown as i32[]).copyWithin(0, 1);
      });`,
      "UNSUPPORTED",
      "readonly",
    ],
    [
      "readonly parameter",
      `const program = new Program(board);
      function mutate(xs: readonly i32[]): void {
        (xs as i32[]).copyWithin(0, 1);
      }
      program.spawn(async () => {
        const xs: i32[] = [1, 2, 3];
        mutate(xs);
      });`,
      "UNSUPPORTED",
      "readonly",
    ],
  ])("rejects copyWithin on %s", async (_, body, code, snippet) => {
    const { diagnostics } = await compile({ board: "pico", source: `${PRELUDE}${body}` });
    expect(diagnostics.some((d) => d.code === code && d.message.includes(snippet))).toBe(true);
  });

  test("warns WATCH_CYCLE for copyWithin in watcher and supports impure object literal in Array.isArray", async () => {
    const cycle = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { xs: [1, 2, 3] as i32[] } });
        program.watch("xs", () => {
          program.state.xs.copyWithin(1, 0);
        });
      `,
    });
    expect(cycle.diagnostics.some((d) => d.code === "WATCH_CYCLE")).toBe(true);

    const out = await runApp(`
      const program = new Program(board, { state: { calls: 0 as i32 } });
      function bump(): i32 {
        program.state.calls += 1;
        return program.state.calls;
      }
      program.spawn(async () => {
        const isArr = Array.isArray({ a: bump(), b: bump() });
        const isNan = Number.isNaN({ a: bump() });
        log(\`\${isArr}:\${isNan}:\${program.state.calls}\`);
      });
    `);
    expect(out).toBe("false:false:3");
  });

  test.skipIf(!avr)(
    "compiles copyWithin and Array.isArray cleanly with avr-gcc for arduino-nano",
    async () => {
      const source = `${PRELUDE}
        const program = new Program(board, { state: { flag: true as bool } });
        program.spawn(async () => {
          const xs: i32[] = [1, 2, 3, 4, 5];
          xs.copyWithin(1, 0, 3);
          const u8 = new Uint8Array([10, 20, 30, 40]);
          u8.copyWithin(-2, 0, 2);
          const f32a = new Float32Array([1.0, 2.0, 3.0]);
          f32a.copyWithin(0, 1);
          const a = Array.isArray(xs);
          const b = Array.isArray(u8);
          const c = Array.isArray(program.state.flag ? xs : undefined);
          log(\`\${xs[1]!} \${u8[2]!} \${f32a[0]!} \${a} \${b} \${c}\`);
        });
      `;
      const c = await compiledC({ board: "arduino-nano", source }, avr);
      expect(c).toContain("memmove(");
      expect(c).toContain("panio_start_index");
    },
  );
});
