import { describe, expect, test } from "bun:test";

import { doctor } from "#builder";

import { compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { bool, i32, u8 } from "@0xp/panio/hal";
import { Program, log, ms, sleep } from "@0xp/panio/std";
`;

async function runApp(body: string, heapBytes?: number): Promise<string> {
  return execute({
    board: "pico",
    source: `${PRELUDE}${body}`,
    harness: heapBytes === undefined ? "test/compiler/arrays.c" : "test/compiler/array-heap.c",
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

describe("lowering and eval-order fixes", () => {
  test("1. optional comparison preserves LHS-before-RHS order and compiles cleanly under -Werror", async () => {
    const out = await runApp(`
      const program = new Program(board, { state: { flag: true as bool } });
      function f(): i32 {
        log("f,");
        return 7;
      }
      function maybeF(): i32 | undefined {
        log("mf,");
        return program.state.flag ? 7 : undefined;
      }
      program.spawn(async () => {
        const a = Object.is(f(), void log("g,"));
        log(\`a=\${a}| \`);
        const b = Object.is(void log("g,"), f());
        log(\`b=\${b}| \`);
        const c = Object.is(f(), (log("g,"), undefined));
        log(\`c=\${c}| \`);
        const d = (f() as i32 | undefined) === void log("g,");
        log(\`d=\${d}| \`);
        const e = (f() as i32 | undefined) !== void log("g,");
        log(\`e=\${e}| \`);
        const opt7: i32 | undefined = program.state.flag ? 7 : undefined;
        const m = Object.is(maybeF(), void log("g,"));
        log(\`m=\${m}| \`);
        const n = Object.is(f(), (log("g,"), opt7));
        log(\`n=\${n}\`);
      });
    `);
    expect(out).toBe(
      "f,g,a=false| g,f,b=false| f,g,c=false| f,g,d=false| f,g,e=true| mf,g,m=false| f,g,n=true",
    );
  });

  test("2. binary ops and calls preserve left-to-right order with comma + log", async () => {
    const out = await runApp(`
      const program = new Program(board, { state: {} });
      function first(): i32 {
        log("first,");
        return 10;
      }
      function take(a: i32, b: i32): i32 {
        return a + b;
      }
      program.spawn(async () => {
        const sum = first() + (log("second,"), 20);
        log(\`\${sum}| \`);
        const called = take(first(), (log("second,"), 20));
        log(\`\${called}| \`);
        const cmp = first() < (log("second,"), 20);
        log(\`\${cmp}\`);
      });
    `);
    expect(out).toBe("first,second,30| first,second,30| first,second,true");
  });

  test("3 & 4. call-site arguments evaluate before defaults, and impure void/comma-undefined trigger defaults", async () => {
    const out = await runApp(`
      interface Box {
        x: i32;
      }
      const program = new Program(board, { state: { n: 10 as i32 } });
      function mark(id: i32): i32 {
        log(\`\${id}\`);
        program.state.n += id;
        return id;
      }
      function f({ x }: Box = { x: mark(1) }, y: i32): i32 {
        return x * 10 + y;
      }
      function g(x: i32 = 42, y: i32 = 7): i32 {
        return x + y;
      }
      function pair(a: i32 = mark(1), b: i32 = mark(2)): i32 {
        return a * 10 + b;
      }
      program.spawn(async () => {
        const r1 = f(undefined, mark(2));
        log(\`:\${r1} \`);
        const r2 = f(void log("a"), mark(2));
        log(\`:\${r2} \`);
        const r3 = f((log("s"), undefined), mark(2));
        log(\`:\${r3} \`);
        const r4 = g(void log("v"));
        log(\`:\${r4} \`);
        const r5 = g((log("c"), undefined), (log("d"), void log("e")));
        log(\`:\${r5} \`);
        const r6 = pair();
        log(\`:\${r6}\`);
      });
    `);
    expect(out).toBe("21:12 a21:12 s21:12 v:49 cde:49 12:12");
  });

  test("3 & 4. heap call arguments and defaults release managed values without leaks", async () => {
    const out = await runApp(
      `
      interface Tagged {
        label: string;
      }
      const program = new Program(board, { state: { tag: "orig" as string } });
      function makeTag(n: i32): string {
        log(\`t\${n},\`);
        program.state.tag = \`mut-\${n}\`;
        return \`tag-\${n}\`;
      }
      function combine(
        { label }: Tagged = { label: makeTag(1) },
        xs: i32[],
        s: string = "none",
      ): string {
        return \`\${label}:\${xs.length}:\${s}\`;
      }
      async function delayTag(n: i32): Promise<string> {
        await sleep(ms(1));
        return \`async-\${n}\`;
      }
      program.spawn(async () => {
        const a = combine(undefined, [1, 2], makeTag(2));
        const b = combine(void \`drop-\${1}\`, [10, 20, 30], program.state.tag);
        const c = combine((void \`c-\${2}\`, undefined), [5, 6], \`dyn-\${3}\`);
        const d = await delayTag(4);
        program.state.tag = "";
        log(\`\${a}|\${b}|\${c}|\${d}\`);
      });
      `,
      4096,
    );
    expect(out).toBe("t2,t1,t1,t1,tag-1:2:tag-2|tag-1:3:mut-1|tag-1:2:dyn-3|async-4");
  });

  test("5. optional bracket access skips index side effects when base is undefined and leaks nothing on heap", async () => {
    const out = await runApp(
      `
      interface Holder {
        a?: Int32Array;
        s?: string[];
      }
      const program = new Program(board, { state: { k: 1 as i32 } });
      program.spawn(async () => {
        let i = 0 as i32;
        const empty: Holder = {};
        const v1 = empty["a"]?.[(i++, 0)];
        const afterEmpty = i;

        const filled: Holder = { a: new Int32Array([42, 99]) };
        const v2 = filled["a"]?.[(i++, 1)];
        const afterFilled = i;

        const oob = filled["a"]?.[(i++, 5)];
        const afterOob = i;

        const isUndefEmpty = empty["a"]?.[(i++, 0)] === undefined;
        const afterCheckEmpty = i;

        const strs: Holder = { s: [\`hi-\${program.state.k}\`] };
        const s1 = empty["s"]?.[(i++, 0)];
        const s2 = strs["s"]?.[(i++, 0)];

        log(
          \`\${v1 ?? -1}:\${afterEmpty} \${v2 ?? -1}:\${afterFilled} \${oob ?? -1}:\${afterOob} \${isUndefEmpty}:\${afterCheckEmpty} \${s1 ?? "-"}:\${s2 ?? "-"}:\${i}\`,
        );
      });
      `,
      4096,
    );
    expect(out).toBe("-1:0 99:1 -1:2 true:2 -:hi-1:3");
  });

  test("5. no-heap optional array field in struct reports DYNAMIC_ALLOC cleanly", async () => {
    const res = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: {} });
        program.spawn(async () => {
          let i = 0 as i32;
          const o: { a?: Int32Array } = {};
          const v = o["a"]?.[(i++, 0)];
          log(\`\${i}:\${v ?? -1}\`);
        });
      `,
    });
    expect(res.diagnostics.some((d) => d.code === "DYNAMIC_ALLOC")).toBe(true);
  });

  test("6. findLast and findLastIndex invoke full initial index range without OOB or heap leaks when cleared", async () => {
    const out = await runApp(
      `
      const program = new Program(board, { state: { k: 1 as i32 } });
      program.spawn(async () => {
        const nums = [1, 2];
        let idxCount = 0 as i32;
        let idxSeen = 0 as i32;
        const rIdx = nums.findLastIndex((x) => {
          idxCount += 1;
          idxSeen = idxSeen * 10 + x;
          nums.length = 0;
          return false;
        });

        const words: string[] = [\`a-\${program.state.k}\`, \`b-\${program.state.k}\`];
        let strCount = 0 as i32;
        let strLens = 0 as i32;
        const rStr = words.findLast((s) => {
          strCount += 1;
          strLens = strLens * 10 + s.length;
          words.length = 0;
          return false;
        });

        const rows: i32[][] = [[10, 20], [30]];
        let rowCount = 0 as i32;
        let rowLens = 0 as i32;
        const rRow = rows.findLastIndex((r) => {
          rowCount += 1;
          rowLens = rowLens * 10 + r.length;
          rows.length = 0;
          return false;
        });

        const red = [1, 2, 3];
        let redCount = 0 as i32;
        const rRed = red.reduceRight((acc, x) => {
          redCount += 1;
          red.length = 0;
          return acc + x;
        }, 0);

        log(
          \`idx:\${rIdx}:\${idxCount}:\${idxSeen} str:\${rStr ?? "-"}:\${strCount}:\${strLens} row:\${rRow}:\${rowCount}:\${rowLens} red:\${rRed}:\${redCount}\`,
        );
      });
      `,
      4096,
    );
    expect(out).toBe("idx:-1:2:20 str:-:2:30 row:-1:2:10 red:3:1");
  });

  test.skipIf(!avr)("compiles all fixes cleanly with avr-gcc for arduino-nano", async () => {
    const source = `${PRELUDE}
      interface Box { x: i32; }
      const program = new Program(board, { state: { n: 0 as u8 } });
      function mark(v: i32): i32 {
        log(\`\${v}\`);
        return v;
      }
      function take({ x }: Box = { x: mark(1) }, y: i32): i32 {
        return x + y;
      }
      program.spawn(async () => {
        const eq = Object.is(mark(1), void log("g"));
        const sum = mark(2) + (log("s"), 3);
        const call = take((log("u"), undefined), mark(4));
        const xs: u8[] = [1, 2];
        const idx = xs.findLastIndex((x) => x > 1);
        log(\`\${eq}:\${sum}:\${call}:\${idx}\`);
      });
    `;
    const c = await compiledC({ board: "arduino-nano", source }, avr);
    expect(c).toContain("panio_app_init");
  });
});
