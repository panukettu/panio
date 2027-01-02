import { describe, expect, test } from "bun:test";

import { compile, execute } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { f32, i32, u8 } from "@0xp/panio/hal";
import { Program, log, ms, sleep } from "@0xp/panio/std";
`;

function runApp(source: string, heapBytes?: number): Promise<string> {
  return execute({
    board: "pico",
    source: `${PRELUDE}${source}`,
    harness: heapBytes === undefined ? "test/compiler/arrays.c" : "test/compiler/array-heap.c",
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

describe("logical assignment operators", () => {
  test("short-circuits locals across int, f32, NaN, bool, string, and optional primitives", async () => {
    const out = await runApp(`
      const program = new Program(board, { state: { rhs: 0 }, devices: {} });

      function bump(v: i32): i32 {
        program.state.rhs += 1;
        return v;
      }

      function bumpF(v: f32): f32 {
        program.state.rhs += 1;
        return v;
      }

      function bumpB(v: boolean): boolean {
        program.state.rhs += 1;
        return v;
      }

      function deadOnly(): i32 {
        program.state.rhs += 100;
        return 999;
      }

      program.spawn(async () => {
        let a: i32 = 0;
        a &&= bump(10);
        const c1 = program.state.rhs;
        a ||= bump(5);
        const c2 = program.state.rhs;
        a ||= bump(20);
        const c3 = program.state.rhs;
        a &&= bump(7);
        const c4 = program.state.rhs;
        a ??= deadOnly();
        const c5 = program.state.rhs;
        log(\`int:\${a}:\${c1}:\${c2}:\${c3}:\${c4}:\${c5} \`);

        let zero: i32 = 0;
        zero ??= bump(5);
        let zeroOr: i32 = 0;
        zeroOr ||= bump(5);
        log(\`zero:\${zero}:\${zeroOr}:\${program.state.rhs} \`);

        let b: boolean = false;
        b ??= bumpB(true);
        const b1 = b;
        b &&= bumpB(true);
        const b2 = b;
        b ||= bumpB(true);
        const b3 = b;
        b ||= bumpB(false);
        b &&= bumpB(false);
        log(\`bool:\${b1}:\${b2}:\${b3}:\${b}:\${program.state.rhs} \`);

        let nanOr: f32 = NaN;
        nanOr ||= bumpF(1);
        let nanAnd: f32 = NaN;
        nanAnd &&= bumpF(2);
        let nanNull: f32 = NaN;
        nanNull ??= bumpF(3);
        let optNan: f32 | undefined = NaN;
        optNan ??= bumpF(4);
        log(\`f32:\${nanOr}:\${nanAnd}:\${nanNull}:\${optNan ?? -1}:\${program.state.rhs} \`);

        let str: string = "";
        str ??= "skip";
        const st1 = str;
        str ||= "a";
        const st2 = str;
        str ||= "skip2";
        str &&= "b";
        type Mode = "" | "on" | "off";
        let mode: Mode = "";
        mode ??= "on";
        const m1 = mode;
        mode ||= "on";
        mode &&= "off";
        log(\`str:[\${st1}]:\${st2}:\${str}:[\${m1}]:\${mode} \`);

        let o: i32 | undefined = undefined;
        o &&= bump(1);
        const o1 = o ?? -1;
        o ??= bump(0);
        const o2 = o ?? -1;
        o ??= bump(9);
        const o3 = o ?? -1;
        o ||= bump(42);
        const o4 = o ?? -1;
        o &&= bump(8);
        const o5 = o ?? -1;
        o &&= undefined;
        const o6 = o ?? -1;
        o ||= bump(3);
        log(\`opt:\${o1}:\${o2}:\${o3}:\${o4}:\${o5}:\${o6}:\${o ?? -1}:\${program.state.rhs}\`);
      });
    `);
    expect(out).toBe(
      "int:7:0:1:1:2:2 zero:0:5:3 bool:false:false:true:false:5 f32:1:NaN:NaN:NaN:6 str:[]:a:b:[]:off opt:-1:0:0:42:8:-1:3:10",
    );
  });

  test("handles heap strings, optional strings, and optional structs without leaks", async () => {
    const out = await runApp(
      `
      interface Item {
        name: string;
        v: i32;
      }

      const program = new Program(board, { state: { rhs: 0 }, devices: {} });

      function makeText(tag: string): string {
        program.state.rhs += 1;
        return \`\${tag}-\${program.state.rhs}\`;
      }

      function makeItem(tag: string, v: i32): Item {
        program.state.rhs += 1;
        return { name: \`\${tag}-\${program.state.rhs}\`, v };
      }

      program.spawn(async () => {
        let s: string = "";
        s ??= makeText("a");
        const s1 = s;
        s &&= makeText("b");
        const s2 = s;
        s ||= makeText("c");
        const s3 = s;
        s ||= makeText("d");
        s &&= \`\${s}!\`;
        log(\`str:[\${s1}]:[\${s2}]:\${s3}:\${s}:\${program.state.rhs} \`);

        let os: string | undefined = "";
        os ??= makeText("e");
        const os1 = os ?? "none";
        os ||= makeText("f");
        const os2 = os ?? "none";
        let osEmpty: string | undefined = undefined;
        osEmpty ??= makeText("g");
        log(\`ostr:[\${os1}]:\${os2}:\${osEmpty ?? "none"}:\${program.state.rhs} \`);

        let item: Item | undefined = undefined;
        item &&= makeItem("skip", 1);
        const i1 = item?.v ?? -1;
        item ??= makeItem("init", 10);
        const i2 = item?.name ?? "-";
        item ??= makeItem("skip2", 20);
        item ||= makeItem("skip3", 30);
        const i3 = item?.v ?? -1;
        item &&= makeItem("next", 40);
        const i4 = item?.name ?? "-";
        item &&= undefined;
        item ||= makeItem("reborn", 50);
        log(\`item:\${i1}:\${i2}:\${i3}:\${i4}:\${item?.name ?? "-"}:\${item?.v ?? -1}:\${program.state.rhs} \`);

        const texts: string[] = ["", "keep"];
        let oob = 5;
        texts[oob] &&= makeText("skip-oob");
        texts[oob] ||= makeText("oob-or");
        texts[oob] ??= makeText("oob-null");
        let i0 = 0;
        texts[i0] ||= makeText("hit");
        let i1Idx = 1;
        texts[i1Idx] ||= makeText("skip-in");
        log(\`arr:\${texts[0]!}:\${texts[1]!}:\${program.state.rhs}\`);
      });
    `,
      4096,
    );
    expect(out).toBe(
      "str:[]:[]:c-1:c-1!:1 ostr:[]:f-2:g-3:3 item:-1:init-4:10:next-5:reborn-6:50:6 arr:hit-9:keep:9",
    );
  });

  test("triggers program.watch only when state fields are actually assigned", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          count: 0,
          flag: false,
          nested: { level: 0 as u8 },
          rhs: 0,
          watches: 0,
        },
        devices: {},
      });

      function nextVal(v: i32): i32 {
        program.state.rhs += 1;
        return v;
      }

      program.watch("count", (v, prev) => {
        program.state.watches += 1;
        log(\`w:\${prev}->\${v} \`);
      });

      program.spawn(async () => {
        program.state.count &&= nextVal(10);
        program.state.count ??= nextVal(20);
        await sleep(ms(20));
        log(\`a:\${program.state.count}:\${program.state.rhs}:\${program.state.watches} \`);

        program.state.count ||= nextVal(5);
        await sleep(ms(20));
        log(\`b:\${program.state.count}:\${program.state.rhs}:\${program.state.watches} \`);

        program.state.count ||= nextVal(99);
        await sleep(ms(20));
        log(\`c:\${program.state.count}:\${program.state.rhs}:\${program.state.watches} \`);

        program.state.count &&= nextVal(7);
        await sleep(ms(20));
        log(\`d:\${program.state.count}:\${program.state.rhs}:\${program.state.watches} \`);

        program.state.flag ||= true;
        program.state.nested.level ||= 3;
        log(\`st:\${program.state.flag}:\${program.state.nested.level}\`);
      });
    `);
    expect(out).toBe("a:0:0:0 w:0->5 b:5:1:1 c:5:1:1 w:5->7 d:7:2:2 st:true:3");
  });

  test("evaluates array index once and handles in-bounds and out-of-bounds elements", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: { idxCalls: 0, rhsCalls: 0, xs: [0, 5, 0], watches: 0 },
        devices: {},
      });

      function pick(i: i32): i32 {
        program.state.idxCalls += 1;
        return i;
      }

      function rhs(v: i32): i32 {
        program.state.rhsCalls += 1;
        return v;
      }

      program.watch("xs", () => {
        program.state.watches += 1;
      });

      program.spawn(async () => {
        const arr: i32[] = [0, 5, 0];
        arr[pick(0)] &&= rhs(11);
        arr[pick(0)] ||= rhs(22);
        arr[pick(1)] ||= rhs(33);
        arr[pick(1)] &&= rhs(44);
        arr[pick(2)] ??= rhs(55);
        log(\`in:\${arr[0]!}:\${arr[1]!}:\${arr[2]!}:\${program.state.idxCalls}:\${program.state.rhsCalls} \`);

        arr[pick(9)] &&= rhs(66);
        const r1 = program.state.rhsCalls;
        arr[pick(9)] ||= rhs(77);
        const r2 = program.state.rhsCalls;
        arr[pick(9)] ??= rhs(88);
        const r3 = program.state.rhsCalls;
        log(\`oob:\${arr[0]!}:\${arr[1]!}:\${arr[2]!}:\${program.state.idxCalls}:\${r1}:\${r2}:\${r3} \`);

        program.state.xs[pick(1)] ||= rhs(100);
        program.state.xs[pick(9)] &&= rhs(101);
        program.state.xs[pick(9)] ||= rhs(102);
        await sleep(ms(20));
        const w0 = program.state.watches;
        program.state.xs[pick(0)] ||= rhs(9);
        await sleep(ms(20));
        log(\`wxs:\${w0}:\${program.state.watches}:\${program.state.xs[0]!}:\${program.state.idxCalls}\`);
      });
    `);
    expect(out).toBe("in:22:44:0:5:2 oob:22:44:0:8:2:3:4 wxs:0:1:9:12");
  });

  test("handles required, optional, and nested unshared local struct fields", async () => {
    const out = await runApp(`
      interface Inner {
        v: i32;
      }
      interface Box {
        count: i32;
        opt?: i32;
        inner?: Inner;
      }

      const program = new Program(board, { state: { rhs: 0 }, devices: {} });

      function bump(v: i32): i32 {
        program.state.rhs += 1;
        return v;
      }

      program.spawn(async () => {
        let box: Box = { count: 0 };
        box.count &&= bump(1);
        box.count ||= bump(4);
        box.count ||= bump(5);
        box.count &&= bump(9);

        box.opt &&= bump(10);
        box.opt ??= bump(0);
        box.opt ??= bump(20);
        const optZero = box.opt ?? -1;
        box.opt ||= bump(42);
        const optOr = box.opt ?? -1;
        box.opt &&= bump(7);

        box.inner ??= { v: bump(3) };
        box.inner ??= { v: bump(4) };
        if (box.inner !== undefined) {
          box.inner.v &&= bump(12);
        }
        const innerV = box.inner?.v ?? -1;
        log(\`struct:\${box.count}:\${optZero}:\${optOr}:\${box.opt ?? -1}:\${innerV}:\${program.state.rhs}\`);
      });
    `);
    expect(out).toBe("struct:9:0:42:7:12:7");
  });

  test("supports await on RHS when short-circuited or taken, and rejects dynamic index with await", async () => {
    const out = await runApp(`
      const program = new Program(board, { state: { calls: 0 }, devices: {} });

      async function fetchNum(v: i32): Promise<i32> {
        await sleep(ms(5));
        program.state.calls += 1;
        return v;
      }

      program.spawn(async () => {
        let x: i32 | undefined = undefined;
        x ??= await fetchNum(10);
        x ??= await fetchNum(20);
        let y: i32 = 0;
        y ||= await fetchNum(30);
        y ||= await fetchNum(40);
        y &&= await fetchNum(50);
        log(\`await:\${x ?? -1}:\${y}:\${program.state.calls}\`);
      });
    `);
    expect(out).toBe("await:10:50:3");

    const { diagnostics } = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { i: 0 }, devices: {} });
        async function fetchNum(): Promise<i32> {
          await sleep(ms(5));
          return 1;
        }
        program.spawn(async () => {
          const xs: i32[] = [0, 1];
          xs[program.state.i] ||= await fetchNum();
        });
      `,
    });
    expect(diagnostics.some((d) => d.code === "AWAIT_POSITION")).toBe(true);
  });

  test("preserves CLOCK_WRAP warnings and reports clear errors for whole-array logical assignment", async () => {
    const wrapped = await compile({
      board: "pico",
      source: `import { board } from "@0xp/panio/board";
import type { u32 } from "@0xp/panio/hal";
import { Program, log, now } from "@0xp/panio/std/core";
const program = new Program(board, { state: { last: 0 as u32 }, devices: {} });
program.spawn(async () => {
  program.state.last ||= now();
  if (now() > program.state.last + 500) log("late");
});
`,
    });
    expect(wrapped.diagnostics.some((d) => d.code === "CLOCK_WRAP")).toBe(true);

    const wholeArray = await compile({
      board: "pico",
      heapBytes: 1024,
      source: `${PRELUDE}
        const program = new Program(board, { state: {}, devices: {} });
        program.spawn(async () => {
          let xs: i32[] = [1];
          xs &&= [2, 3];
          log(\`\${xs.length}\`);
        });
      `,
    });
    expect(
      wholeArray.diagnostics.some(
        (d) => d.code === "UNSUPPORTED" && d.message.includes("logical assignment"),
      ),
    ).toBe(true);
  });
});
