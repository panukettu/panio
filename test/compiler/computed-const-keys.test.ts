import { describe, expect, test } from "bun:test";
import path from "node:path";

import { getBoard } from "#boards";
import { doctor } from "#builder";
import { compileProject } from "#compiler";

import { compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { i32, u8 } from "@0xp/panio/hal";
import { Program, err, log, ms, now, ok, sleep } from "@0xp/panio/std/core";
import type { Result } from "@0xp/panio/std/core";
`;

function runApp(
  source: string,
  options: { readonly heapBytes?: number; readonly files?: Readonly<Record<string, string>> } = {},
): Promise<string> {
  const { heapBytes, files } = options;
  return execute({
    board: "pico",
    source: `${PRELUDE}${source}`,
    harness: heapBytes === undefined ? "test/compiler/arrays.c" : "test/compiler/array-heap.c",
    ...(heapBytes !== undefined && { heapBytes }),
    ...(files !== undefined && { files }),
  });
}

function compileHttp(state: string, routeSource: string) {
  const entry = "src/main.ts";
  const main = `import { board } from "@0xp/panio/board";
    import { Program, Wifi } from "@0xp/panio/std";
    import { HttpServer } from "@0xp/panio/std/http";
    export const program = new Program(board, {
      state: { ${state} },
      devices: { wifi: new Wifi(board.wifi), web: new HttpServer(board.wifi) },
    });
    program.spawn(async () => {
      if (!(await program.devices.wifi.connect("home")).ok) return;
      if (!(await program.devices.web.start()).ok) return;
    });`;
  return compileProject({
    board: getBoard("picow"),
    projectRoot: path.relative(process.cwd(), path.join(import.meta.dir, "virtual")),
    entry,
    http: { prefix: "/api", routeFiles: ["test/route.ts"], assets: [] },
    virtualFiles: { [entry]: main, "src/api/test/route.ts": routeSource },
  });
}

describe("computed constant keys in object literals", () => {
  test("supports const string, enum, dashed, integer keys, nested literals, spreads, flash tables, and constant folding", async () => {
    const out = await runApp(`
      const KEY = "alpha";
      const DASH = "a-b";
      const NUM = 2;
      const NEST = "inner";
      const VAL = "v";

      enum Field {
        Tag = "kind",
        Score = "score",
        Slot = 3,
      }

      const MOD_REC = {
        [KEY]: 10,
        [DASH]: 20,
        [1 + 1]: 30,
        [Field.Score]: 40,
        [NEST]: { [VAL]: 50 },
        arr: [7, 8, 9] as const,
      };

      const FOLDED_LEN = MOD_REC[KEY] - 7;
      const FOLDED_SUM =
        MOD_REC[DASH] + MOD_REC[1 + 1]! + MOD_REC[Field.Score] + MOD_REC[NEST][VAL] + MOD_REC["arr"][1]!;
      const { [KEY]: DESTR_FOLDED } = MOD_REC;

      interface Entry {
        alpha: i32;
        "a-b": i32;
        2: i32;
        3: i32;
        inner: { v: i32 };
      }

      const FLASH_TABLE: readonly Entry[] = [
        { [KEY]: 1, ["a-b"]: 2, [NUM]: 3, [Field.Slot]: 4, [NEST]: { [VAL]: 5 } },
        { [KEY]: 6, [DASH]: 7, [(1 + 1) as 2]: 8, [Field.Slot]: 9, [NEST]: { [VAL]: 10 } },
      ] as const;

      interface OptBox {
        alpha: i32;
        "a-b"?: i32;
      }

      type Msg = { kind: "num"; score: i32 } | { kind: "flag"; ok: boolean };

      const program = new Program(board, {
        state: {
          [KEY]: 1,
          [1 + 1]: 2,
          [NEST]: { [VAL]: 3 },
        },
        devices: {},
      });

      program.spawn(async () => {
        const fixed = new Uint8Array(FOLDED_LEN);
        const base: Entry = {
          [KEY]: 100,
          [DASH]: 200,
          [NUM]: 300,
          [Field.Slot]: 400,
          [NEST]: { [VAL]: 500 },
        };
        const updated: Entry = { ...base, [KEY]: 111, [DASH]: 222 };
        const partial: OptBox = { [KEY]: 5 };
        const merged: OptBox = { [DASH]: 77, ...partial };
        const overridden: OptBox = { ...partial, [KEY]: 9 };
        const msg: Msg = { [Field.Tag]: "num", [Field.Score]: 88 };

        const t0 = FLASH_TABLE[0]!;
        const t1 = FLASH_TABLE[1]!;
        const stSum = program.state[KEY] + program.state[2]! + program.state[NEST][VAL];
        const msgScore = msg[Field.Tag] === "num" ? msg[Field.Score] : 0;

        log(
          \`fold:\${fixed.length}:\${FOLDED_SUM}:\${DESTR_FOLDED} \` +
            \`loc:\${base[KEY]}:\${base["a-b"]}:\${base[NUM]}:\${base[Field.Slot]}:\${base[NEST][VAL]} \` +
            \`spr:\${updated[KEY]}:\${updated[DASH]}:\${merged[DASH] ?? -1}:\${overridden[KEY]} \` +
            \`tbl:\${t0[KEY] + t0[DASH] + t0[NUM] + t0[Field.Slot] + t0[NEST][VAL]}:\${t1[NUM] + t1[NEST][VAL]} \` +
            \`st:\${stSum} msg:\${msgScore}\`,
        );
      });
    `);
    expect(out).toBe(
      "fold:3:148:10 loc:100:200:300:400:500 spr:111:222:77:9 tbl:15:18 st:6 msg:88",
    );
  });
});

describe("struct, union, Result, and state bracket access", () => {
  test("supports bracket reads, optional chaining, partial union fields, Result, and arrays/TypedArrays", async () => {
    const out = await runApp(`
      const K_A = "a";
      const K_B = "b";
      const K_DASH = "x-y";
      const K_OPT = "opt";
      const K_INNER = "inner";
      const K_KIND = "kind";
      const K_OK = "ok";
      const K_VAL = "value";
      const K_ERR = "error";
      const K_LEN = "length";
      const K_BYTES = "byteLength";
      const K_BPE = "BYTES_PER_ELEMENT";

      interface Box {
        a: i32;
        "x-y": i32;
        opt?: i32;
        inner?: { a: i32; opt?: i32 };
      }

      type Tagged =
        | { kind: "left"; a: i32; b?: never }
        | { kind: "right"; b: i32; a?: never };

      type Shaped =
        | { a: i32; shared: i32; b?: never }
        | { b: i32; shared: i32; a?: never };

      function makeOpt(present: boolean): Box | undefined {
        return present ? { [K_A]: 7, [K_DASH]: 9, [K_INNER]: { [K_A]: 11 } } : undefined;
      }

      function makeRes(good: boolean): Result<i32, "bad"> {
        return good ? ok(42) : err("bad");
      }

      function describeTagged(u: Tagged): i32 {
        switch (u[K_KIND]) {
          case "left":
            return u[K_A] * 10;
          case "right":
            return u[K_B] * 100;
        }
      }

      function readPartialTagged(u: Tagged): i32 {
        return (u[K_A] ?? -1) * 10 + (u[K_B] ?? -2);
      }

      function readShaped(s: Shaped): i32 {
        return s["shared"] + (s[K_A] ?? -1);
      }

      const program = new Program(board, { state: {}, devices: {} });

      program.spawn(async () => {
        const box: Box = { [K_A]: 3, [K_DASH]: 4 };
        const some = makeOpt(true);
        const none = makeOpt(false);

        const u1: Tagged = { [K_KIND]: "left", [K_A]: 5 };
        const u2: Tagged = { [K_KIND]: "right", [K_B]: 6 };
        const s1: Shaped = { [K_A]: 2, shared: 10 };
        const s2: Shaped = { [K_B]: 8, shared: 20 };

        const r1 = makeRes(true);
        const r2 = makeRes(false);
        const r1Out = r1[K_OK] ? r1[K_VAL] : -1;
        const r2Out = r2[K_OK] ? "ok" : r2[K_ERR];

        const nums: i32[] = [10, 20, 30];
        const bytes = new Uint16Array([4, 5, 6]);
        let idx: i32 = 1;

        log(
          \`opt:\${box?.[K_A] ?? -1}:\${box[K_OPT] ?? 99}:\${box[K_OPT] === undefined} \` +
            \`ch:\${some?.[K_A] ?? -1}:\${some?.[K_INNER]?.[K_A] ?? -1}:\${some?.[K_INNER]?.[K_OPT] ?? 55}:\${none?.[K_A] ?? -1} \` +
            \`tu:\${describeTagged(u1)}:\${describeTagged(u2)}:\${readPartialTagged(u1)}:\${readPartialTagged(u2)}:\${u2[K_A] === undefined} \` +
            \`su:\${readShaped(s1)}:\${readShaped(s2)} \` +
            \`res:\${r1Out}:\${r2Out} \` +
            \`arr:\${nums[idx] ?? -1}:\${nums[0] ?? -1}:\${nums[K_LEN]}:\${bytes[2] ?? 0}:\${bytes[K_BYTES]}:\${bytes[K_BPE]}\`,
        );
      });
    `);
    expect(out).toBe(
      "opt:3:99:true ch:7:11:55:-1 tu:50:600:48:-4:true su:12:19 res:42:bad arr:20:10:3:6:6:2",
    );
  });

  test("supports bracket writes, compound/logical/update assignments, and program.state watchers", async () => {
    const out = await runApp(`
      const K_COUNT = "count";
      const K_FLAG = "flag";
      const K_OPT = "opt";
      const K_DASH = "a-b";
      const K_GRP = "grp";
      const K_VAL = "val";
      const K_XS = "xs";

      const program = new Program(board, {
        state: {
          [K_COUNT]: 0,
          [K_FLAG]: false,
          [K_GRP]: { [K_VAL]: 10 },
          [K_XS]: [1, 2, 3],
          sideCalls: 0,
          watchedCount: 0,
          watchedGrp: 0,
          watchedArr: 0,
        },
        devices: {},
      });

      program.watch(K_COUNT, (next, prev) => {
        program.state.watchedCount = next * 100 + prev;
      });

      program.watch(() => program.state[K_GRP][K_VAL], (next) => {
        program.state.watchedGrp = next;
      });

      program.watch(K_XS, (xs) => {
        program.state.watchedArr = xs[0] ?? 0;
      });

      interface Counter {
        count: i32;
        "a-b": i32;
        flag: boolean;
        opt?: i32;
        grp: { val: i32 };
      }

      function bump(n: i32): i32 {
        program.state.sideCalls += 1;
        return n;
      }

      program.spawn(async () => {
        const local: Counter = {
          [K_COUNT]: 1,
          [K_DASH]: 10,
          [K_FLAG]: false,
          [K_GRP]: { [K_VAL]: 5 },
        };
        local[K_COUNT] = 4;
        local[K_COUNT] += 3;
        local[K_COUNT]++;
        --local[K_DASH];
        local[K_FLAG] ||= true;
        local[K_FLAG] &&= false;
        local[K_OPT] ??= bump(77);
        local[K_OPT] ??= bump(88);
        local[K_GRP][K_VAL] += 6;
        local.grp[K_VAL]++;

        program.state[K_COUNT] = 2;
        program.state[K_COUNT] += 3;
        program.state[K_COUNT]++;
        program.state[K_FLAG] ||= true;
        program.state[K_GRP][K_VAL] += 5;
        program.state[K_XS][0] = 9;
        program.state[K_XS] = [9, 8, 7];

        await sleep(ms(1));

        log(
          \`loc:\${local[K_COUNT]}:\${local[K_DASH]}:\${local[K_FLAG]}:\${local[K_OPT] ?? 0}:\${local[K_GRP][K_VAL]}:sc\${program.state.sideCalls} \` +
            \`st:\${program.state[K_COUNT]}:\${program.state[K_FLAG]}:\${program.state[K_GRP][K_VAL]}:\${program.state[K_XS][1] ?? 0} \` +
            \`w:\${program.state.watchedCount}:\${program.state.watchedGrp}:\${program.state.watchedArr}\`,
        );
      });
    `);
    expect(out).toBe("loc:8:9:false:77:12:sc1 st:6:true:15:8 w:600:15:9");
  });
});

describe("computed constant keys in object destructuring", () => {
  test("supports local, defaults, nested, state groups, functions, arrows, callbacks, and for...of", async () => {
    const out = await runApp(`
      const K_A = "a";
      const K_B = "b";
      const K_DASH = "dash-key";
      const K_OUTER = "outer";
      const K_INNER = "inner";
      const K_GRP = "grp";

      enum Keys {
        X = "x",
        Y = "y",
      }

      interface Item {
        a: i32;
        b?: i32;
        "dash-key": i32;
        outer?: { inner?: i32 };
      }

      interface Point {
        x: i32;
        y?: i32;
      }

      type PartialU = { a: i32; b?: never } | { b: i32; a?: never };

      function readPartialU(u: PartialU): i32 {
        const { [K_A]: ua = 7, [K_B]: ub = 9 } = u;
        return ua * 10 + ub;
      }

      const program = new Program(board, {
        state: {
          calls: 0,
          [K_GRP]: { [K_A]: 42 },
        },
        devices: {},
      });

      function fallback(v: i32): i32 {
        program.state.calls += 1;
        return v;
      }

      function sumItem({ [K_A]: a, [K_B]: b = 10, [K_OUTER]: { [K_INNER]: iv = 5 } = {} }: Item): i32 {
        return a + b + iv;
      }

      const arrowPt = ({ [Keys.X]: x, [Keys.Y]: y = x * 2 }: Point = { [Keys.X]: 3 }): i32 => x + y;

      program.spawn(async () => {
        const item1: Item = { [K_A]: 1, [K_B]: 0, [K_DASH]: 7, [K_OUTER]: { [K_INNER]: 2 } };
        const item2: Item = { [K_A]: 4, [K_DASH]: 8 };

        const {
          [K_A]: a1,
          [K_B]: b1 = fallback(99),
          [K_DASH]: d1,
          [K_OUTER]: { [K_INNER]: i1 = fallback(88) } = {},
        } = item1;

        const {
          [K_B]: b2 = fallback(20),
          [K_OUTER]: { [K_INNER]: i2 = fallback(30) } = {},
        } = item2;

        const { [K_GRP]: { [K_A]: stateA } } = program.state;

        const pts: Point[] = [{ [Keys.X]: 1 }, { [Keys.X]: 2, [Keys.Y]: 5 }];
        const mapped = pts.map(({ [Keys.X]: x, [Keys.Y]: y = 10 }) => x + y);

        let loopSum: i32 = 0;
        for (const { [K_A]: la, [K_B]: lb = 3 } of [item1, item2]) {
          loopSum += la + lb;
        }

        log(
          \`d1:\${a1}:\${b1}:\${d1}:\${i1} \` +
            \`d2:\${b2}:\${i2}:c\${program.state.calls} \` +
            \`st:\${stateA} \` +
            \`fn:\${sumItem(item1)}:\${sumItem(item2)}:\${arrowPt()}:\${arrowPt({ [Keys.X]: 4, [Keys.Y]: 1 })} \` +
            \`cb:\${mapped.join(",")} \` +
            \`for:\${loopSum} \` +
            \`pu:\${readPartialU({ [K_A]: 2 })}:\${readPartialU({ [K_B]: 4 })}\`,
        );
      });
    `);
    expect(out).toBe("d1:1:0:7:2 d2:20:30:c2 st:42 fn:3:19:9:5 cb:11,7 for:8 pu:29:74");
  });
});

describe("heap safety and zero-leak tests", () => {
  test("manages heap strings and arrays through computed keys, bracket mutations, optionals, and destructuring without leaks", async () => {
    const out = await runApp(
      `
      const K_NAME = "name";
      const K_TAG = "tag";
      const K_LIST = "list";
      const K_NEST = "nest";

      interface Rec {
        name: string;
        tag?: string;
        list: i32[];
        nest?: { name?: string };
      }

      async function formatRec({ [K_NAME]: n, [K_TAG]: t = \`def-\${n}\`, [K_NEST]: { [K_NAME]: nn = "none" } = {} }: Rec): Promise<string> {
        await sleep(ms(1));
        return \`\${n}/\${t}/\${nn}\`;
      }

      const program = new Program(board, { state: {}, devices: {} });

      program.spawn(async () => {
        const rec: Rec = {
          [K_NAME]: \`hi-\${1}\`,
          [K_LIST]: [1, 2],
          [K_NEST]: { [K_NAME]: \`sub-\${2}\` },
        };
        rec[K_NAME] += "!";
        rec[K_TAG] ??= \`opt-\${3}\`;
        rec[K_LIST].push(3);
        const firstElem = rec[K_LIST][0] ?? 0;
        const optRec: Rec | undefined = { [K_NAME]: rec[K_NAME], [K_TAG]: rec[K_TAG], [K_LIST]: [4], [K_NEST]: { [K_NAME]: \`sub-\${2}\` } };
        const readTag = optRec?.[K_TAG] ?? "-";
        const nestedName = optRec?.[K_NEST]?.[K_NAME] ?? "-";
        const formatted = await formatRec({ [K_NAME]: \`a-\${4}\`, [K_LIST]: [9] });
        log(\`\${rec[K_NAME]} \${readTag} \${nestedName} \${firstElem}:\${rec[K_LIST].length} \${formatted}\`);
      });
      `,
      { heapBytes: 4096 },
    );
    expect(out).toBe("hi-1! opt-3 sub-2 1:3 a-4/def-a-4/none");
  });
});

describe("static analyses, diagnostics, HTTP, and AVR build", () => {
  test("triggers WATCH_CYCLE, CLOCK_WRAP, EVALUATION_ORDER, and BORROWED_TEXT via bracket access", async () => {
    const watchCycle = await compile({
      board: "pico",
      source: `${PRELUDE}
        const K = "n";
        const program = new Program(board, { state: { [K]: 0 }, devices: {} });
        program.watch(K, () => {
          program.state[K] += 1;
        });
      `,
    });
    expect(watchCycle.diagnostics.map(({ code }) => code)).toContain("WATCH_CYCLE");

    const clockWrap = await compile({
      board: "pico",
      source: `${PRELUDE}
        const K = "deadline";
        const program = new Program(board, { state: { [K]: 0 }, devices: {} });
        program.spawn(async () => {
          program.state[K] = now() + 500;
          if (now() < program.state[K]) {
            log("wait");
          }
        });
      `,
    });
    expect(clockWrap.diagnostics.map(({ code }) => code)).toContain("CLOCK_WRAP");

    const evalOrder = await compile({
      board: "pico",
      source: `${PRELUDE}
        const K = "n";
        const program = new Program(board, { state: { [K]: 0 }, devices: {} });
        function bump(): i32 {
          program.state[K] += 1;
          return 1;
        }
        program.spawn(async () => {
          const x = program.state[K] + bump();
          log(\`\${x}\`);
        });
      `,
    });
    expect(evalOrder.diagnostics.map(({ code }) => code)).toContain("EVALUATION_ORDER");

    const borrowed = await compileHttp(
      'note: ""',
      `import { Response, type Request } from "@0xp/panio/std/http";
      import { program } from "../../main.ts";
      const NOTE = "note";
      const PATH = "path";
      export function GET(req: Request) {
        program.state[NOTE] = req[PATH];
        return Response.json({ [NOTE]: req.query("k") ?? req.header("x-h") ?? "" });
      }`,
    );
    expect(borrowed.diagnostics.map(({ code }) => code)).toContain("BORROWED_TEXT");

    const borrowedDestr = await compileHttp(
      'note: ""',
      `import { Response, type Request } from "@0xp/panio/std/http";
      import { program } from "../../main.ts";
      const NOTE = "note";
      const PATH = "path";
      export function GET(req: Request) {
        const { [PATH]: p } = req;
        program.state[NOTE] = p;
        return Response.text("ok");
      }`,
    );
    expect(borrowedDestr.diagnostics.map(({ code }) => code)).toContain("BORROWED_TEXT");

    const crossCore = await compile({
      board: "pico",
      source: `${PRELUDE}
        const K = "shared";
        const program = new Program(board, { state: { [K]: 0 }, devices: {} });
        program.spawn(async () => {
          program.state[K] += 1;
        });
        program.spawn1(async () => {
          log(\`\${program.state[K]}\`);
        });
      `,
    });
    expect(crossCore.diagnostics.filter(({ severity }) => severity === "error")).toEqual([]);
    expect(crossCore.output?.header).toContain("PANIO_SHARED int32_t shared;");

    const replaced = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { xs: [1, 2] as i32[] }, devices: {} });
        const box = { arr: program.state.xs };
        program.spawn(async () => {
          program.state.xs = [9, 8, 7];
          log(\`\${box["arr"][0]!}\`);
        });
      `,
    });
    expect(replaced.diagnostics.some(({ code }) => code === "ARRAY_REPLACED")).toBe(true);

    const optChainOut = await runApp(`
      const program = new Program(board, {
        state: { hits: 5 as i32, g: { a: 7 as i32 } },
        devices: {},
      });
      program.spawn(async () => {
        const s = program.state;
        const a = s?.hits;
        const b = program?.state.hits;
        const c = s.g?.a;
        const d = Math?.max(3, 9);
        log(\`\${a}:\${b}:\${c}:\${d}\`);
      });
    `);
    expect(optChainOut).toBe("5:5:7:9");

    const deviceOpts = await compile({
      board: "pico",
      source: `import { board } from "@0xp/panio/board";
        import { Button, Program, Uart, ms } from "@0xp/panio/std";
        const PULL = "pull";
        const KEYS = "keys";
        const DEBOUNCE = "debounce";
        const TX = "tx";
        const RX = "rx";
        const btn = new Button(board.pins.GP2, { [PULL]: "up" });
        const port = new Uart(board.uart0, { [TX]: board.pins.GP0, [RX]: board.pins.GP1 });
        const program = new Program(board, {
          state: { a: 1 },
          persist: { [KEYS]: ["a"], [DEBOUNCE]: ms(500) },
          devices: { btn, port },
        });
        program.spawn(async () => {
          if (btn.isPressed()) program.state.a += 1;
          await port.write("ok");
        });
      `,
    });
    expect(deviceOpts.diagnostics).toEqual([]);
    expect(deviceOpts.output?.source).toContain("PANIO_GPIO_PULL_UP");
    expect(deviceOpts.output?.source).toContain("persist");

    const pinConflict = await compile({
      board: "pico",
      source: `import { board } from "@0xp/panio/board";
        import { Button, Program, Uart } from "@0xp/panio/std";
        const TX = "tx";
        const RX = "rx";
        const btn = new Button(board.pins.GP0, { pull: "up" });
        const port = new Uart(board.uart0, { [TX]: board.pins.GP0, [RX]: board.pins.GP1 });
        const program = new Program(board, { devices: { btn, port } });
        program.spawn(async () => {
          if (btn.isPressed()) await port.write("ok");
        });
      `,
    });
    expect(pinConflict.diagnostics.some(({ code }) => code === "PIN_CONFLICT")).toBe(true);
  });

  test("preserves HTTP req.query, req.header, and Response.json with computed keys", async () => {
    const result = await compileHttp(
      "count: 0",
      `import { Response, type Request } from "@0xp/panio/std/http";
      const K_Q = "q";
      const K_H = "h";
      const K_P = "path";
      export function GET(req: Request) {
        return Response.json({
          [K_Q]: req.query("k") ?? "",
          [K_H]: req.header("x-hdr") ?? "",
          [K_P]: req[K_P],
        });
      }`,
    );
    expect(result.diagnostics.filter(({ severity }) => severity === "error")).toEqual([]);
    expect(result.output?.source).toContain('panio_json_write_key(w, "q")');
    expect(result.output?.source).toContain('panio_json_write_key(w, "h")');
    expect(result.output?.source).toContain('panio_json_write_key(w, "path")');
  });

  test.each([
    [
      "non-constant bracket read on struct",
      `const program = new Program(board, { state: {}, devices: {} });
       program.spawn(async () => {
         const obj: { a: i32; b: i32 } = { a: 1, b: 2 };
         let k: "a" | "b" = "a";
         k = "b";
         log(\`\${obj[k]}\`);
       });`,
    ],
    [
      "non-constant bracket write on struct",
      `const program = new Program(board, { state: {}, devices: {} });
       program.spawn(async () => {
         const obj: { a: i32; b: i32 } = { a: 1, b: 2 };
         let k: "a" | "b" = "a";
         k = "b";
         obj[k] = 5;
       });`,
    ],
    [
      "non-constant bracket read on optional struct",
      `const program = new Program(board, { state: {}, devices: {} });
       program.spawn(async () => {
         const obj: { a: i32; b: i32 } | undefined = { a: 1, b: 2 };
         let k: "a" | "b" = "a";
         k = "b";
         log(\`\${obj?.[k] ?? 0}\`);
       });`,
    ],
    [
      "non-constant bracket read on union",
      `type U = { kind: "a"; x: i32 } | { kind: "b"; x: i32 };
       const program = new Program(board, { state: {}, devices: {} });
       program.spawn(async () => {
         const u: U = { kind: "a", x: 1 };
         let k: "x" = "x";
         log(\`\${u[k]}\`);
       });`,
    ],
    [
      "non-constant bracket access on program.state",
      `const program = new Program(board, { state: { a: 1, b: 2 }, devices: {} });
       program.spawn(async () => {
         let k: "a" | "b" = "a";
         k = "b";
         program.state[k] = 3;
       });`,
    ],
    [
      "non-constant computed key in object literal",
      `const program = new Program(board, { state: {}, devices: {} });
       program.spawn(async () => {
         let k = "a";
         k = "b";
         const o = { [k]: 1 };
         log(\`\${o.a ?? 0}\`);
       });`,
    ],
    [
      "non-constant computed key in object destructuring",
      `const program = new Program(board, { state: {}, devices: {} });
       program.spawn(async () => {
         const obj: { a: i32; b: i32 } = { a: 1, b: 2 };
         let k: "a" | "b" = "a";
         k = "b";
         const { [k]: v } = obj;
         log(\`\${v}\`);
       });`,
    ],
    [
      "non-constant computed key in parameter destructuring",
      `let k: "a" | "b" = "a";
       function read({ [k]: v }: { a: i32; b: i32 }): i32 { return v; }
       const program = new Program(board, { state: {}, devices: {} });
       program.spawn(async () => { log(\`\${read({ a: 1, b: 2 })}\`); });`,
    ],
    [
      "non-constant computed key in program.state",
      `let k = "a";
       k = "b";
       const program = new Program(board, { state: { [k]: 1 }, devices: {} });`,
    ],
    [
      "float computed key in object literal",
      `const F = 1.5;
       const program = new Program(board, { state: {}, devices: {} });
       program.spawn(async () => {
         const o = { [F]: 1 };
         log(\`\${o[1.5]}\`);
       });`,
    ],
    [
      "enum reverse mapping via bracket",
      `enum E { A = 0, B = 1 }
       const program = new Program(board, { state: {}, devices: {} });
       program.spawn(async () => { log(E[0]); });`,
    ],
    [
      "writing union tag via bracket",
      `const K = "kind";
       type U = { kind: "a"; x: i32 } | { kind: "b"; x: i32 };
       function mutate(u: U): void {
         if (u[K] === "a") { u[K] = "a"; }
       }
       const program = new Program(board, { state: {}, devices: {} });
       program.spawn(async () => { mutate({ kind: "a", x: 1 }); });`,
    ],
  ])("reports UNSUPPORTED for %s", async (_, source) => {
    const { diagnostics, output } = await compile({ board: "pico", source: `${PRELUDE}${source}` });
    expect(output).toBeUndefined();
    expect(diagnostics.map(({ code }) => code)).toContain("UNSUPPORTED");
  });

  test.skipIf(avr === undefined)("compiles cleanly with avr-gcc for arduino-nano", async () => {
    const c = await compiledC(
      {
        board: "arduino-nano",
        source: `${PRELUDE}
          const K_VAL = "val";
          const K_DASH = "a-b";
          const K_NUM = 2;

          enum Tag {
            Kind = "kind",
            Data = "data",
          }

          interface Rec {
            val: u8;
            "a-b": u8;
            2: u8;
          }

          const TABLE: readonly Rec[] = [
            { [K_VAL]: 1, [K_DASH]: 2, [K_NUM]: 3 },
          ] as const;

          type Ev = { kind: "a"; data: u8 } | { kind: "b"; flag: boolean };

          const program = new Program(board, {
            state: { [K_VAL]: 0 as u8 },
            devices: {},
          });

          program.watch(K_VAL, (v) => {
            log(\`w:\${v}\`);
          });

          function extract({ [K_VAL]: v, [K_DASH]: d }: Rec): u8 {
            return (v + d) as u8;
          }

          program.spawn(async () => {
            const r: Rec = { [K_VAL]: 4, [K_DASH]: 5, [K_NUM]: 6 };
            r[K_VAL] = (r[K_VAL] + 1) as u8;
            const opt: Rec | undefined = { [K_VAL]: 7, [K_DASH]: 8, [K_NUM]: 9 };
            const ev: Ev = { [Tag.Kind]: "a", [Tag.Data]: 9 };
            const evVal = ev[Tag.Kind] === "a" ? ev[Tag.Data] : 0;
            const { [K_NUM]: num } = TABLE[0]!;
            program.state[K_VAL] = (extract({ ...r }) + (opt?.[K_DASH] ?? 0) + evVal + num) as u8;
          });
        `,
      },
      avr,
    );
    expect(c).toContain("state_set_val");
  });
});
