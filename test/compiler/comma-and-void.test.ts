import { describe, expect, test } from "bun:test";

import { doctor } from "#builder";

import { compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import { ok, type Result, type bool, type f32, type i32, type u8 } from "@0xp/panio/hal";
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

describe("comma sequence operator and unary void", () => {
  test("executes comma in for headers (with continue), statements, expressions, structs, results, optionals, conditions, and splice", async () => {
    const out = await runApp(`
      interface Pt {
        x: i32;
        y: i32;
      }
      const program = new Program(board, {
        state: {
          steps: 0 as i32,
          flag: true as bool,
          off: false as bool,
        },
      });
      function bump(delta: i32 = 1): i32 {
        program.state.steps += delta;
        return program.state.steps;
      }
      function makeResult(): Result<i32, string> {
        return (bump(10), ok(5));
      }
      async function asyncDouble(n: i32): Promise<i32> {
        await sleep(ms(1));
        return n * 2;
      }
      program.spawn(async () => {
        const s = program.state;

        // Multi-variable for header with comma incrementor and continue
        let pairs = 0 as i32;
        for (let i = 0, j = 5; i < j; i++, j--) {
          if (i === 1) continue;
          pairs = pairs * 100 + i * 10 + j;
        }

        // Assignment-list initializer and compound-assignment comma incrementor
        let a = 0 as i32;
        let b = 0 as i32;
        let sum = 0 as i32;
        for (a = 0, b = 1; a < 6; a += 2, b += 3) {
          sum += a + b;
        }

        // Static bounded push inside loop with comma incrementor (no heap needed)
        const bounded: i32[] = [];
        for (let i = 0, j = 10; i < 4; i++, j--) {
          bounded.push(i + j);
        }

        // Comma in statements and nested expressions
        bump(1), bump(2), bump(3);
        const beforeExpr = s.steps;
        const val = (bump(1), bump(2), 42);
        const afterExpr = s.steps;

        // Comma with structs, Result, destructuring, and in-operator
        const pt: Pt = (bump(1), { x: 7, y: 8 });
        const res = makeResult();
        const resVal = res.ok ? res.value : -1;
        const hasX = "x" in (bump(1), { x: 1 });
        const { x: dx } = (bump(1), { x: 99 });

        // Comma with optionals and conditions
        const optPresent: i32 | undefined = s.flag ? 11 : undefined;
        const optMissing: i32 | undefined = s.off ? 22 : undefined;
        const q1 = (bump(1), optPresent) ?? 9;
        const q2 = (bump(1), optMissing) ?? 9;
        const optAssigned: i32 | undefined = (bump(1), undefined);
        const optAssigned2: i32 | undefined = (bump(1), 77);
        const q3 = (bump(1), optAssigned) ?? 13;

        let condHits = 0 as i32;
        if ((bump(1), s.flag)) condHits += 1;
        if ((bump(1), s.off)) condHits += 10;

        // Discarded splice on left of comma (no buffer needed)
        const xs: i32[] = [10, 20, 30];
        const afterSplice = (xs.splice(0, 1), 42);

        // Comma with async/await on left, right, and both sides
        const aw1 = (await sleep(ms(1)), 7);
        const aw2 = (bump(1), await asyncDouble(6));
        const aw3 = (await sleep(ms(1)), await asyncDouble(5));

        // Element assignment evaluates index before RHS comma mutates it
        const arr: i32[] = [1, 2, 3];
        let idx = 0 as i32;
        arr[idx] = (idx = 2, 7);

        log(
          \`pairs=\${pairs} sum=\${sum} bnd=\${bounded.join(",")} steps=\${beforeExpr}:\${afterExpr}:\${s.steps} val=\${val} pt=\${pt.x},\${pt.y} res=\${resVal} in=\${hasX}:\${dx} q=\${q1},\${q2},\${q3},\${optAssigned ?? -1},\${optAssigned2 ?? -1} cond=\${condHits} sp=\${afterSplice}:\${xs.join(",")} aw=\${aw1},\${aw2},\${aw3} idx=\${idx}:\${arr.join(",")}\`,
        );
      });
    `);
    expect(out).toBe(
      "pairs=523 sum=18 bnd=10,10,10,10 steps=6:9:30 val=42 pt=7,8 res=5 in=true:99 q=11,9,13,-1,77 cond=1 sp=42:20,30 aw=7,12,10 idx=2:7,2,3",
    );
  });

  test("executes unary void with pure void 0 and impure operands across all positions", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          hits: 0 as i32,
          flag: true as bool,
          off: false as bool,
        },
      });
      function bump(delta: i32 = 1): i32 {
        program.state.hits += delta;
        return program.state.hits;
      }
      const addArrow = (x: i32) => void bump(x);
      program.spawn(async () => {
        const s = program.state;
        const optPresent: i32 | undefined = s.flag ? 33 : undefined;
        const optMissing: i32 | undefined = s.off ? 44 : undefined;

        // Pure void 0
        const eq1 = optMissing === void 0;
        const eq2 = optPresent !== void 0;
        const eq3 = void 0 === optMissing;
        const eq4 = void 0 === undefined;
        const voidAlias: i32 | undefined = void 0;
        const nul = voidAlias ?? 42;
        const bool0 = Boolean(void 0);
        const not0 = !voidAlias;
        const nan0 = Number.isNaN(void 0);
        const obj0 = Object.is(void 0, undefined);
        const arr0 = Array.isArray(void 0);

        // Impure void in arrow callbacks (inline & named)
        const nums: i32[] = [1, 2, 3];
        nums.forEach((n) => void bump(n));
        const afterForEach = s.hits;
        nums.forEach(addArrow);
        const afterNamed = s.hits;

        // Impure void in optional assignments & conditionals
        const u1: i32 | undefined = void bump(1);
        let u2: i32 | undefined = 5;
        u2 = void bump(1);
        const u3: i32 | undefined = s.flag ? void bump(1) : 99;
        const u4 = u1 ?? optPresent ?? 0;

        // Impure void in conditions (side effect runs, branch not taken)
        let taken = 0 as i32;
        if (s.flag && void bump(1)) taken += 1;
        if (u3) taken += 10;
        const boolImp = Boolean(void bump(1));

        // Impure void in equality, predicates, and await
        const eqImp1 = void bump(1) === undefined;
        const eqImp2 = void bump(1) !== undefined;
        const eqImp3 = optMissing === void bump(1);
        const eqImp4 = optPresent === void bump(1);
        const objImp1 = Object.is(optMissing, void bump(1));
        const objImp2 = Object.is(optPresent, void bump(1));
        const nanImp = Number.isNaN(void bump(1));
        const arrImp = Array.isArray(void bump(1));
        void (await sleep(ms(1)));

        // void discarding splice
        const xs: i32[] = [1, 2, 3];
        void xs.splice(1, 1);

        log(
          \`p=\${eq1}:\${eq2}:\${eq3}:\${eq4}:\${nul}:\${bool0}:\${not0}:\${nan0}:\${obj0}:\${arr0} cb=\${afterForEach}:\${afterNamed} u=\${u1 ?? -1}:\${u2 ?? -1}:\${u3 ?? -1}:\${u4} c=\${taken}:\${boolImp} e=\${eqImp1}:\${eqImp2}:\${eqImp3}:\${eqImp4}:\${objImp1}:\${objImp2} pr=\${nanImp}:\${arrImp} sp=\${xs.join(",")} hits=\${s.hits}\`,
        );
      });
    `);
    expect(out).toBe(
      "p=true:true:true:true:42:false:true:false:true:false cb=6:12 u=-1:-1:-1:33 c=0:false e=true:false:true:false:true:false pr=false:false sp=1,3 hits=25",
    );
  });

  test("folds pure void 0 and pure comma expressions at compile time", async () => {
    const source = `${PRELUDE}
      const FOLDED_NUM = (Math.abs(-1), 2) + (Boolean(0), 4);
      const FOLDED_FLOAT: f32 = (Math.abs(-1), Math.sqrt(4));
      const FOLDED_BOOL = Boolean(void 0);
      const VOID_ALIAS: i32 | undefined = void 0;
      const FOLDED_NULLISH = VOID_ALIAS ?? 42;
      const FOLDED_EQ = void 0 === undefined;
      const FOLDED_NEQ = void 0 !== undefined;
      const COMMA_UNDEF: i32 | undefined = (Math.abs(-1), void 0);
      const FOLDED_COMMA_UNDEF = COMMA_UNDEF ?? 99;
      const program = new Program(board, {
        state: {
          n: FOLDED_NUM as i32,
          f: FOLDED_FLOAT as f32,
          b: FOLDED_BOOL as bool,
          q: FOLDED_NULLISH as i32,
          eq: FOLDED_EQ as bool,
          neq: FOLDED_NEQ as bool,
          cu: FOLDED_COMMA_UNDEF as i32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const arr = new Uint8Array((Math.abs(-1), 3));
        log(\`\${s.n}:\${s.f}:\${s.b}:\${s.q}:\${s.eq}:\${s.neq}:\${s.cu}:\${arr.length}\`);
      });
    `;
    const out = await execute({
      board: "pico",
      source,
      harness: "test/compiler/arrays.c",
    });
    expect(out).toBe("6:2:false:42:true:false:99:3");

    const c = await compiledC({ board: "pico", source });
    expect(c).toContain(
      ".n = 6, .f = 2.0f, .b = false, .q = 42, .eq = true, .neq = false, .cu = 99",
    );
    expect(c).toContain("static uint8_t arr_arr[3];");
  });

  test("drops discarded heap strings and arrays on comma/void without leaks", async () => {
    const out = await runApp(
      `
      const program = new Program(board, { state: { k: 1 as i32 } });
      function makeStr(tag: string, n: i32): string {
        return \`\${tag}-\${n}\`;
      }
      async function asyncTag(n: i32): Promise<string> {
        await sleep(ms(1));
        return \`post-await-\${n}\`;
      }
      program.spawn(async () => {
        const k = program.state.k;

        // Heap string discarded on left of comma
        const kept: string = (makeStr("drop", k), \`keep-\${k}\`);

        // Heap array of heap strings discarded on left of comma and under void
        const num = ([\`a-\${k}\`, \`b-\${k}\`].reverse(), 42);
        void \`void-str-\${k}\`;
        void [\`va-\${k}\`, \`vb-\${k}\`];

        // Loop with comma incrementor creating and discarding heap strings
        let total = 0 as i32;
        for (let i = 0, j = 3; i < j; void \`iter-\${i}\`, i++, j--) {
          total += i + j;
        }

        // Async comma with discarded heap string before await
        const afterAwait: string = (makeStr("pre-await", k), await asyncTag(k));

        log(\`\${kept}:\${num}:\${total}:\${afterAwait}\`);
      });
      `,
      4096,
    );
    expect(out).toBe("keep-1:42:6:post-await-1");
  });

  test("diagnoses floating promise under void and counter wrap with comma incrementor", async () => {
    const floating = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: {} });
        async function work(): Promise<void> {
          await sleep(ms(1));
        }
        program.spawn(async () => {
          void work();
        });
      `,
    });
    expect(floating.diagnostics.some((d) => d.code === "FLOATING_PROMISE")).toBe(true);

    const wrap = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { sum: 0 as i32 } });
        program.spawn(async () => {
          for (let i: u8 = 0, j: i32 = 300; i < 256; i++, j--) {
            program.state.sum += j;
          }
        });
      `,
    });
    expect(wrap.diagnostics.some((d) => d.code === "NUMBER_RANGE")).toBe(true);
    const wrapCond = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { hits: 0 as i32 } });
        function bump(): i32 {
          program.state.hits += 1;
          return program.state.hits;
        }
        program.spawn(async () => {
          for (let i: u8 = 0; (bump(), i < 256); i++) {
            bump();
          }
        });
      `,
    });
    expect(wrapCond.diagnostics.some((d) => d.code === "NUMBER_RANGE")).toBe(true);

    const heapArrayComma = await compile({
      board: "pico",
      heapBytes: 4096,
      source: `${PRELUDE}
        const program = new Program(board, { state: { n: 0 as i32 } });
        function bump(): i32 {
          program.state.n += 1;
          return program.state.n;
        }
        program.spawn(async () => {
          const a: i32[] = [1, 2];
          const b = (bump(), a);
          log(\`\${b.length}\`);
        });
      `,
    });
    expect(heapArrayComma.diagnostics.some((d) => d.code === "UNSUPPORTED")).toBe(true);

    const borrowed = await compile({
      board: "pico",
      source: `import { board } from "@0xp/panio/board";
        import { Program, Uart } from "@0xp/panio/std";
        const port = new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1 });
        const program = new Program(board, { state: { name: "" as string, n: 0 }, devices: { port } });
        function bump(): number { program.state.n += 1; return program.state.n; }
        program.spawn(async () => {
          const line = await port.readLine();
          if (line.ok) program.state.name = (bump(), line.value);
        });
      `,
    });
    expect(borrowed.diagnostics.some((d) => d.code === "BORROWED_TEXT")).toBe(true);

    const watchCycle = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, {
          state: { a: 0 as i32, b: 0 as i32, arr: [1, 2] as i32[], hits: 0 as i32 },
        });
        function bump(): i32 {
          program.state.hits += 1;
          return program.state.hits;
        }
        program.watch("a", () => {
          program.state.a += 1, bump();
        });
        program.watch("b", () => {
          void program.state.b++;
        });
        program.watch("arr", () => {
          bump(), program.state.arr.reverse();
        });
      `,
    });
    expect(watchCycle.diagnostics.filter((d) => d.code === "WATCH_CYCLE")).toHaveLength(3);

    const blocking = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { go: false as bool } });
        program.spawn(async () => {
          let k = 0 as i32;
          while ((k++, !program.state.go)) {}
          log(\`\${k}\`);
        });
      `,
    });
    expect(blocking.diagnostics.some((d) => d.code === "BLOCKING_LOOP")).toBe(true);

    const ignoredResult = await compile({
      board: "picow",
      source: `import { board } from "@0xp/panio/board";
        import { Program, UdpSocket, Wifi } from "@0xp/panio/std";
        const program = new Program(board, {
          state: { k: 0 },
          devices: { wifi: new Wifi(board.wifi), udp: new UdpSocket(board.wifi) },
        });
        program.spawn(async () => {
          const d = program.devices;
          const joined = await d.wifi.connect("home");
          if (!joined.ok) return;
          d.udp.bind(), program.state.k++;
        });
      `,
    });
    expect(ignoredResult.diagnostics.some((d) => d.code === "IGNORED_RESULT")).toBe(true);
  });

  test.skipIf(!avr)("compiles comma and void cleanly with avr-gcc for arduino-nano", async () => {
    const source = `${PRELUDE}
        const program = new Program(board, { state: { n: 0 as i32, flag: true as bool } });
        function bump(): i32 {
          program.state.n += 1;
          return program.state.n;
        }
        program.spawn(async () => {
          let acc = 0 as i32;
          for (let i = 0, j = 6; i < j; i++, j--) {
            if (i === 1) continue;
            acc += i + j;
          }
          const v = (bump(), 10);
          const opt: i32 | undefined = void bump();
          const missing: i32 | undefined = void 0;
          const f = opt === void 0 ? missing ?? 5 : 0;
          const b = Boolean(void bump());
          log(\`\${acc}:\${v}:\${f}:\${b}:\${program.state.n}\`);
        });
      `;
    const c = await compiledC({ board: "arduino-nano", source }, avr);
    expect(c).toContain("panio_app_init");
  });
});
