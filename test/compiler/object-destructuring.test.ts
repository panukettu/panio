import { describe, expect, test } from "bun:test";

import { doctor } from "#builder";

import { compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { f32, i32, u8 } from "@0xp/panio/hal";
import { Channel, Led, log, ms, sleep } from "@0xp/panio/std";
import { Program } from "@0xp/panio/std/core";
const program = new Program(board, { state: { calls: 0, led: { isOn: true } }, devices: {} });
`;

function wrap(body: string): string {
  return `${PRELUDE}${body}`;
}

async function runApp(
  body: string,
  options: { readonly files?: Readonly<Record<string, string>>; readonly heapBytes?: number } = {},
): Promise<string> {
  const { files, heapBytes } = options;
  return execute({
    board: "pico",
    source: wrap(body),
    harness: heapBytes === undefined ? "test/compiler/arrays.c" : "test/compiler/array-heap.c",
    ...(files !== undefined && { files }),
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

describe("destructured object parameters", () => {
  test("supports functions, arrows, expressions, multiple params, defaults, renaming, and cross-module helpers", async () => {
    const out = await runApp(
      `
      import { scalePoint, sumOpts } from "./helpers.ts";

      interface Point {
        x: i32;
        y: i32;
      }

      interface Opts {
        x?: i32;
        y?: i32;
        label?: string;
      }

      function addPoints(param: i32, { x, y }: Point, { x: dx, y: dy }: Point): i32 {
        return param + x + dx + y + dy;
      }

      const arrow = ({ x = 1, y = x * 2 }: Opts = {}): i32 => x + y;

      const expr = function ({ x: a = 5, label = "ok" }: Opts = { x: 10 }): string {
        return label === "ok" ? \`ok:\${a}\` : \`no:\${a}\`;
      };

      function withBase(base: i32, { x = base, y = x + base }: Opts): i32 {
        return x * 10 + y;
      }

      type Shape = { a: i32; b?: never } | { b: i32; a?: never };
      function readShape({ a = 7, b = 9 }: Shape): i32 {
        return a * 100 + b;
      }

      function sumPt({ x, y = 1 }: Opts): i32 {
        return (x ?? 0) + y;
      }

      program.spawn(async () => {
        const pts: Opts[] = [{ x: 1 }, { x: 2, y: 3 }, { y: 4 }];
        const mapped = pts.map(sumPt);
        log(
          [
            \`add:\${addPoints(100, { x: 1, y: 2 }, { x: 3, y: 4 })}\`,
            \`ar:\${arrow()}:\${arrow(undefined)}:\${arrow({ x: 4 })}:\${arrow({ x: 0, y: 0 })}\`,
            \`ex:\${expr()}:\${expr({ label: "hi" })}\`,
            \`base:\${withBase(3, {})}:\${withBase(3, { x: 5 })}\`,
            \`sh:\${readShape({ a: 2 })}:\${readShape({ b: 4 })}\`,
            \`mod:\${scalePoint({ x: 3, y: 4 }, 2)}:\${sumOpts()}:\${sumOpts({ a: 5 })}\`,
            \`cb:\${mapped.join(",")}\`,
          ].join(" "),
        );
      });
      `,
      {
        files: {
          "helpers.ts": `import type { i32 } from "@0xp/panio/hal";
export interface Vec {
  x: i32;
  y: i32;
}
export interface PairOpts {
  a?: i32;
  b?: i32;
}
export function scalePoint({ x, y }: Vec, factor: i32): i32 {
  return (x + y) * factor;
}
export function sumOpts({ a = 2, b = 3 }: PairOpts = {}): i32 {
  return a + b;
}
`,
        },
        heapBytes: 2048,
      },
    );
    expect(out).toBe("add:110 ar:3:3:12:0 ex:ok:10:no:5 base:36:58 sh:209:704 mod:14:5:8 cb:2,5,4");
  });

  test("preserves destructured parameters across await in async functions and arrows without heap leaks", async () => {
    const out = await runApp(
      `
      interface Job {
        id: i32;
        tag?: string;
        meta?: { retries?: i32 };
      }

      async function runJob({ id, tag = \`job-\${id}\`, meta: { retries = 2 } = {} }: Job): Promise<string> {
        await sleep(ms(1));
        return \`\${tag}#\${retries}\`;
      }

      const runArrow = async ({ id, tag = "def" }: Job): Promise<i32> => {
        await sleep(ms(1));
        return id + tag.length;
      };

      program.spawn(async () => {
        const a = await runJob({ id: 1 });
        const b = await runJob({ id: 2, tag: "custom", meta: { retries: 5 } });
        const c = await runArrow({ id: 10 });
        const d = await runArrow({ id: 10, tag: "xy" });
        log(\`\${a} \${b} \${c} \${d}\`);
      });
      `,
      { heapBytes: 2048 },
    );
    expect(out).toBe("job-1#2 custom#5 13 12");
  });
});

describe("default values in object destructuring", () => {
  test("short-circuits defaults for 0, false, empty string, NaN, and required fields, and chains bindings", async () => {
    const out = await runApp(`
      interface Flags {
        n?: i32;
        ok?: boolean;
        s?: string;
        f?: f32;
        req: i32;
      }

      function bump(val: i32): i32 {
        program.state.calls += 1;
        return val;
      }

      function bumpBool(): boolean {
        program.state.calls += 1;
        return true;
      }

      function bumpStr(): string {
        program.state.calls += 1;
        return "fallback";
      }

      function bumpF32(): f32 {
        program.state.calls += 1;
        return 9.5;
      }

      type PartialU = { a: i32; b?: never } | { b: i32; a?: never };

      function readPartial(u: PartialU): i32 {
        const { a = bump(50), b = bump(60) } = u;
        return a * 100 + b;
      }

      program.spawn(async () => {
        const present: Flags = { n: 0, ok: false, s: "", f: NaN, req: 7 };
        const {
          n = bump(1),
          ok = bumpBool(),
          s = bumpStr(),
          f = bumpF32(),
          req = bump(99),
        } = present;
        log(\`p:\${n}:\${ok}:\${s.length}:\${f !== f}:\${req}:c\${program.state.calls} \`);

        const missing: Flags = { req: 8 };
        const {
          n: mn = bump(11),
          ok: mok = bumpBool(),
          s: msVal = bumpStr(),
          f: mf = bumpF32(),
        } = missing;
        log(\`m:\${mn}:\${mok}:\${msVal}:\${mf}:c\${program.state.calls} \`);

        const chainOpts: { a?: i32; b?: i32 } = {};
        const { a = 2, b = a * 3 } = chainOpts;
        const chainSome: { a?: i32; b?: i32 } = { a: 5 };
        const { a: ca = 2, b: cb = ca * 3 } = chainSome;
        log(\`ch:\${a}:\${b}:\${ca}:\${cb} \`);

        const u1: PartialU = { a: 0 };
        const u2: PartialU = { b: 4 };
        const { a: u1a = bump(50), b: u1b = bump(60) } = u1;
        const { a: u2a = bump(70), b: u2b = bump(80) } = u2;
        log(\`u:\${u1a}:\${u1b}:\${u2a}:\${u2b}:\${readPartial(u1)}:\${readPartial(u2)}:c\${program.state.calls} \`);

        const maybeNum: i32 | undefined = undefined;
        const optSrc: { v?: i32 } = {};
        const { v = maybeNum } = optSrc;
        let { a: litA = 10, b: litB = 20 } = { a: 0 } as { a?: i32; b?: i32 };
        litA += 1;
        litB += 2;
        log(\`opt:\${v === undefined}:\${litA}:\${litB}\`);
      });
    `);
    expect(out).toBe(
      "p:0:false:0:true:7:c0 m:11:true:fallback:9.5:c4 ch:2:6:5:15 u:0:60:70:4:60:5004:c8 opt:true:1:22",
    );
  });

  test("works in for...of, inline callbacks, and with heap strings without leaks", async () => {
    const out = await runApp(
      `
      interface Item {
        id: i32;
        label?: string;
        weight?: i32;
      }

      function makeLabel(id: i32): string {
        program.state.calls += 1;
        return \`item-\${id}\`;
      }

      program.spawn(async () => {
        const items: Item[] = [
          { id: 1 },
          { id: 2, label: "two", weight: 0 },
          { id: 3, weight: 5 },
        ];
        for (const { id, label = makeLabel(id), weight = 10 } of items) {
          log(\`\${label}=\${weight} \`);
        }
        const weights = items.map(({ weight = 10 }) => weight);
        log(\`w:\${weights.join(",")}:c\${program.state.calls}\`);
      });
      `,
      { heapBytes: 2048 },
    );
    expect(out).toBe("item-1=10 two=0 item-3=5 w:10,0,5:c2");
  });
});

describe("multi-level nested object destructuring", () => {
  test("destructures 2-level and 3-level structs with inner/outer defaults, single evaluation, flash tables, and state groups", async () => {
    const out = await runApp(`
      interface Pos {
        x: i32;
        y?: i32;
      }
      interface Player {
        pos: Pos;
        tag?: string;
      }
      interface Deep {
        a?: {
          b?: {
            c?: i32;
          };
        };
      }

      function bump(v: i32): i32 {
        program.state.calls += 1;
        return v;
      }

      function makePlayer(x: i32): Player {
        program.state.calls += 1;
        return { pos: { x, y: x * 2 } };
      }

      const FLASH_PLAYERS: readonly Player[] = [
        { pos: { x: 1 }, tag: "p1" },
        { pos: { x: 2, y: 8 } },
      ];

      const STATIC_CFG: { port?: i32; nested?: { rate?: i32 } } = { nested: {} };
      const {
        port: CFG_PORT = 8080,
        nested: { rate: CFG_RATE = 115200 } = {},
      } = STATIC_CFG;

      function makeInner(): { c?: i32 } {
        program.state.calls += 1;
        return {};
      }

      program.spawn(async () => {
        const {
          led: { isOn },
        } = program.state;
        const {
          pos: { x, y = 9 },
          tag = "a",
        } = makePlayer(3);
        log(\`st:\${isOn} pl:\${x}:\${y}:\${tag}:c\${program.state.calls} \`);

        const dEmpty: Deep = {};
        const dMid: Deep = { a: {} };
        const dZero: Deep = { a: { b: { c: 0 } } };
        const { a: { b: { c: c1 = bump(5) } = {} } = {} } = dEmpty;
        const { a: { b: { c: c2 = bump(6) } = { c: 9 } } = {} } = dMid;
        const { a: { b: { c: c3 = bump(7) } = { c: 9 } } = {} } = dZero;
        const { a: { b: { c: c4 = bump(8) } = { c: 12 } } = { b: { c: 15 } } } = dEmpty;
        const { a: { b: {} = makeInner() } = {} } = dEmpty;
        const { a: { b: {} = makeInner() } = {} } = dZero;
        log(\`deep:\${c1}:\${c2}:\${c3}:\${c4}:c\${program.state.calls} \`);

        const mutPlayer = { pos: { x: 4, y: 5 } };
        const { pos: { x: mx0, y: my0 } } = mutPlayer;
        mutPlayer.pos.x = 99;
        log(\`mut:\${mx0}:\${my0}:\${mutPlayer.pos.x} cfg:\${CFG_PORT}:\${CFG_RATE} \`);

        for (const { pos: { x: fx, y: fy = 0 }, tag: ft = "def" } of FLASH_PLAYERS) {
          log(\`f:\${fx}:\${fy}:\${ft} \`);
        }

        const xs = FLASH_PLAYERS.map(({ pos: { x: mx, y: my = 1 } }) => mx + my);
        log(\`m:\${xs.join(",")}\`);
      });
    `);
    expect(out).toBe(
      "st:true pl:3:6:a:c1 deep:5:9:0:15:c3 mut:4:5:99 cfg:8080:115200 f:1:0:p1 f:2:8:def m:2,10",
    );
  });

  test("handles nested heap structs, heap strings, and optional heap array fields without leaks", async () => {
    const out = await runApp(
      `
      interface Inner {
        label?: string;
        nums?: i32[];
      }
      interface Box {
        inner?: Inner;
      }

      function readBox(box: Box, n: i32): string {
        const {
          inner: { label = \`in-\${n}\`, nums = [n, n + 1] } = { label: \`out-\${n}\` },
        } = box;
        return \`\${label}:[\${nums.join(",")}]\`;
      }

      program.spawn(async () => {
        const a = readBox({}, 1);
        const b = readBox({ inner: {} }, 2);
        const c = readBox({ inner: { label: "kept", nums: [9] } }, 3);
        log(\`\${a} \${b} \${c}\`);
      });
      `,
      { heapBytes: 4096 },
    );
    expect(out).toBe("out-1:[1,2] in-2:[2,3] kept:[9]");
  });
});

describe("object destructuring diagnostics", () => {
  test.each([
    [
      "rest property in variable destructuring",
      `program.spawn(async () => {
        const pt = { x: 1, y: 2 };
        const { x, ...rest } = pt;
        log(\`\${x}:\${rest.y}\`);
      });`,
      "UNSUPPORTED",
      "rest",
    ],
    [
      "rest property in parameter destructuring",
      `function f({ x, ...rest }: { x: i32; y: i32 }): i32 {
        return x + rest.y;
      }
      program.spawn(async () => { log(\`\${f({ x: 1, y: 2 })}\`); });`,
      "UNSUPPORTED",
      "rest",
    ],
    [
      "rest parameter",
      `function f(...xs: i32[]): i32 {
        return xs.length;
      }
      program.spawn(async () => { log(\`\${f(1, 2)}\`); });`,
      "UNSUPPORTED",
      "rest",
    ],
    [
      "array destructuring in variable",
      `program.spawn(async () => {
        const xs: [i32, i32] = [1, 2];
        const [a, b] = xs;
        log(\`\${a + b}\`);
      });`,
      "UNSUPPORTED",
      "array destructuring",
    ],
    [
      "array destructuring in parameter",
      `function f([a, b]: [i32, i32]): i32 {
        return a + b;
      }
      program.spawn(async () => { log(\`\${f([1, 2])}\`); });`,
      "UNSUPPORTED",
      "array destructuring",
    ],
    [
      "nested array destructuring",
      `program.spawn(async () => {
        const box: { xs: [i32, i32] } = { xs: [1, 2] };
        const { xs: [a] } = box;
        log(\`\${a}\`);
      });`,
      "UNSUPPORTED",
      "array destructuring",
    ],
    [
      "destructured device parameter",
      `function blink({ on }: Led): void {
        on();
      }
      const led = new Led(board.pins.LED);
      program.spawn(async () => { blink(led); });`,
      "UNSUPPORTED",
      "fixed-size C layout",
    ],
    [
      "destructured channel parameter",
      `function peek({ length }: Channel<i32, 4>): i32 {
        return length;
      }
      const ch = new Channel<i32, 4>(4);
      program.spawn(async () => { log(\`\${peek(ch)}\`); });`,
      "UNSUPPORTED",
      "fixed-size C layout",
    ],
    [
      "await in destructuring default",
      `async function fetchDef(): Promise<i32> {
        await sleep(ms(1));
        return 5;
      }
      program.spawn(async () => {
        const opts: { a?: i32 } = {};
        const { a = await fetchDef() } = opts;
        log(\`\${a}\`);
      });`,
      "AWAIT_POSITION",
      "const",
    ],
  ])("rejects %s", async (_, body, code, fragment) => {
    const { diagnostics } = await compile({
      board: "pico",
      source: wrap(body),
      heapBytes: 2048,
    });
    expect(
      diagnostics.some(
        (d) => d.code === code && d.message.toLowerCase().includes(fragment.toLowerCase()),
      ),
    ).toBe(true);
  });

  test.skipIf(!avr)("compiles object destructuring cleanly with avr-gcc", async () => {
    const source = wrap(`
      interface Inner { v?: i32 }
      interface Box { x: i32; inner?: Inner }
      function total({ x, inner: { v = 7 } = {} }: Box = { x: 3 }): i32 {
        return x + v;
      }
      const TABLE: readonly Box[] = [{ x: 1, inner: { v: 2 } }, { x: 4 }];
      program.spawn(async () => {
        let sum: i32 = total();
        for (const { x, inner: { v = 5 } = {} } of TABLE) {
          sum += x + v;
        }
        log(\`\${sum}\`);
      });
    `);
    await compiledC({ board: "arduino-nano", source }, avr);
  });
});
