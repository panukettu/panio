import { describe, expect, test } from "bun:test";

import { doctor } from "#builder";

import { compile, compiledC, execute } from "./c11.ts";

const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { f32, i32, u32, u8 } from "@0xp/panio/hal";
import { log } from "@0xp/panio/std";
import { Program } from "@0xp/panio/std/core";
const program = new Program(board, { state: { calls: 0 }, devices: {} });
`;

function wrap(body: string): string {
  return `${PRELUDE}${body}`;
}

async function runApp(body: string, heapBytes?: number): Promise<string> {
  return execute({
    board: "pico",
    source: wrap(body),
    harness: heapBytes === undefined ? "test/compiler/arrays.c" : "test/compiler/array-heap.c",
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

describe("array reverse methods on static and flash arrays", () => {
  test("findLastIndex and findLast scan from the end with inline, named, and narrowing callbacks", async () => {
    const out = await runApp(`
      interface Track {
        name: string;
        score: i32;
      }
      type Mode = "fast" | "slow";

      const nums: readonly u8[] = [10, 20, 30, 20, 40];
      const empty: readonly i32[] = [];
      const tracks: readonly Track[] = [
        { name: "a", score: 5 },
        { name: "b", score: 9 },
        { name: "c", score: 9 },
      ];
      const words: readonly string[] = ["fast", "other", "slow", "nope"];
      const tuple: [i32, i32, i32, i32] = [0, 7, 0, 7];

      function isTwenty(x: number): boolean {
        return x === 20;
      }

      function isMode(s: string): s is Mode {
        return s === "fast" || s === "slow";
      }

      function matchAbove(x: number): boolean | undefined {
        if (x > 25) {
          return true;
        }
        return;
      }

      program.spawn(async () => {
        let order = 0;
        const idx = nums.findLastIndex((x, i) => {
          order = order * 10 + i;
          return x === 20;
        });
        const namedIdx = nums.findLastIndex(isTwenty);
        const missIdx = nums.findLastIndex((x) => x > 99);
        const emptyIdx = empty.findLastIndex(() => {
          program.state.calls += 1;
          return true;
        });
        const implicitIdx = nums.findLastIndex(matchAbove);
        const tupleIdx = tuple.findLastIndex((b) => b === 7);

        const lastTrack = tracks.findLast((t) => t.score === 9);
        const missTrack = tracks.findLast((t) => t.score === 0);
        const emptyFound = empty.findLast(() => true);
        const mode: Mode | undefined = words.findLast(isMode);
        const missMode = ["x", "y"].findLast(isMode);
        const gt15 = nums.findLast((x, i) => x > 15 && i < 3) ?? 0;

        log(
          \`idx:\${idx}:\${order}:\${namedIdx}:\${missIdx}:\${emptyIdx}:\${program.state.calls}:\${implicitIdx}:\${tupleIdx} \`,
        );
        log(
          \`find:\${lastTrack?.name ?? "-"}:\${missTrack?.name ?? "-"}:\${emptyFound === undefined}:\${mode ?? "-"}:\${missMode ?? "-"}:\${gt15}\`,
        );
      });
    `);
    expect(out).toBe("idx:3:43:3:-1:-1:0:4:3 find:c:-:true:slow:-:30");
  });

  test("lastIndexOf handles fromIndex bounds, negative indices, side effects, NaN, strings, and ring buffers", async () => {
    const out = await runApp(`
      type Mode = "idle" | "fast" | "slow";
      const xs: readonly i32[] = [10, 20, 10, 30, 10];
      const empty: readonly i32[] = [];
      const names: readonly string[] = ["a", "b", "a", "c"];
      const modes: readonly Mode[] = ["fast", "slow", "fast"];
      const flags: readonly boolean[] = [true, false, true];

      function target(v: i32): i32 {
        program.state.calls += 1;
        return v;
      }

      program.spawn(async () => {
        const missing: i32 | undefined = program.state.calls > 9 ? 1 : undefined;
        const present: i32 | undefined = program.state.calls === 0 ? 1 : undefined;
        const big: u32 = 4_000_000_000;
        const negInf: i32 = -2_147_483_648;

        log(
          \`base:\${xs.lastIndexOf(target(10))}:\${xs.lastIndexOf(10, undefined)}:\${xs.lastIndexOf(10, missing)}:\${xs.lastIndexOf(10, present)}:\${program.state.calls} \`,
        );
        log(
          \`pos:\${xs.lastIndexOf(10, 0)}:\${xs.lastIndexOf(20, 0)}:\${xs.lastIndexOf(10, 3)}:\${xs.lastIndexOf(10, 4)}:\${xs.lastIndexOf(10, 99)}:\${xs.lastIndexOf(10, big)} \`,
        );
        log(
          \`neg:\${xs.lastIndexOf(10, -1)}:\${xs.lastIndexOf(10, -2)}:\${xs.lastIndexOf(10, -5)}:\${xs.lastIndexOf(20, -5)}:\${xs.lastIndexOf(10, -6)}:\${xs.lastIndexOf(10, negInf)} \`,
        );
        log(
          \`empty:\${empty.lastIndexOf(10)}:\${empty.lastIndexOf(10, 0)}:\${empty.lastIndexOf(10, -1)} \`,
        );

        const zero: f32 = program.state.calls - 1;
        const floats: f32[] = [1.5, zero / zero, 1.5];
        log(
          \`types:\${floats.lastIndexOf(floats[1]!)}:\${floats.lastIndexOf(1.5)}:\${names.lastIndexOf("a")}:\${names.lastIndexOf("a", 1)}:\${modes.lastIndexOf("fast")}:\${flags.lastIndexOf(true, 1)} \`,
        );

        const mut: u8[] = [1, 2, 1, 9, 1];
        const afterPop = mut.lastIndexOf(1, mut.pop()!);
        const afterOptPop = mut.lastIndexOf(1, mut.pop());
        log(\`pop:\${afterPop}:\${afterOptPop}:\${mut.length} \`);

        const ring: i32[] = [];
        for (let i = 0; i < 6; i++) {
          ring.push(i % 2);
          if (ring.length > 4) ring.shift();
        }
        log(\`ring:\${ring.lastIndexOf(0)}:\${ring.lastIndexOf(1)}:\${ring.lastIndexOf(0, 1)}\`);
      });
    `);
    expect(out).toBe(
      "base:4:0:0:0:1 pos:0:-1:2:4:4:4 neg:4:2:0:-1:-1:-1 empty:-1:-1:-1 types:-1:2:2:0:2:0 pop:0:2:3 ring:2:3:0",
    );
  });

  test("reduceRight iterates in reverse with numbers, u32 widening, structs, and optional accumulators", async () => {
    const out = await runApp(`
      interface Acc {
        sum: i32;
        lastIdx: i32;
      }
      type Maybe = i32 | undefined;

      const digits: readonly i32[] = [1, 2, 3, 4];
      const empty: readonly i32[] = [];
      const tall: readonly u32[] = [4_294_967_295, 1, 2];

      function combine(acc: number, x: number): number {
        return acc * 10 + x;
      }

      function firstLarge(kept: Maybe, x: i32): Maybe {
        return kept === undefined && x > 2 ? x : kept;
      }

      program.spawn(async () => {
        const rev = digits.reduceRight(combine, 0);
        const withIdx = digits.reduceRight((acc, x, i) => acc * 100 + x * 10 + i, 0);
        const emptyVal = empty.reduceRight((acc, x) => {
          program.state.calls += 1;
          return acc + x;
        }, 42);
        const wide = tall.reduceRight((sum, x) => sum + x, 0);
        const st = digits.reduceRight<Acc>(
          (acc, x, i) => ({ sum: acc.sum + x, lastIdx: i }),
          { sum: 0, lastIdx: -1 },
        );
        const opt = digits.reduceRight(firstLarge, undefined as Maybe);
        const optMiss = [1, 2].reduceRight(firstLarge, undefined as Maybe);
        const implicitOpt = digits.reduceRight((_: Maybe, x) => {
          if (x === 2) return x;
        }, undefined as Maybe);

        log(
          \`num:\${rev}:\${withIdx}:\${emptyVal}:\${program.state.calls}:\${wide} st:\${st.sum}:\${st.lastIdx} opt:\${opt ?? -1}:\${optMiss === undefined}:\${implicitOpt === undefined}\`,
        );
      });
    `);
    expect(out).toBe("num:4321:43322110:42:0:4294967298 st:10:0 opt:4:true:true");
  });
});

describe("array reverse methods on heap arrays", () => {
  test("handles heap strings, nested arrays, managed arguments, and length mutations without leaks or OOB", async () => {
    const out = await runApp(
      `
      function replace(xs: string[]): i32 {
        xs[0] = "gone";
        return 10;
      }

      program.spawn(async () => {
        const words: string[] = [];
        for (let i = 0; i < 4; i++) {
          words.push(\`w\${i % 2}\`);
        }
        const joined = words.reduceRight((acc, w) => \`\${acc}\${w},\`, "");
        const lastW1 = words.lastIndexOf(\`w\${1}\`);
        const lastW0 = words.lastIndexOf(\`w\${0}\`, -2);

        const src = [\`tag-\${1}\`, "other"];
        const hay = ["tag-1", "x", "tag-1"];
        const managedIdx = hay.lastIndexOf(src.at(0)!, replace(src));

        const rows: i32[][] = [[1], [2, 3], [4, 5]];
        const lastPair = rows.findLast((r) => r.length === 2);
        const lastPairIdx = rows.findLastIndex((r) => r.length === 2);

        const growing = [1, 2, 3];
        let grownOrder = 0;
        growing.reduceRight((acc, x) => {
          grownOrder = grownOrder * 10 + x;
          if (x === 3) growing.push(9);
          return acc + x;
        }, 0);

        const shrinking = [10, 20, 30, 40];
        let shrinkSum = 0;
        let shrinkCalls = 0;
        shrinking.findLastIndex((x) => {
          shrinkCalls += 1;
          shrinkSum += x;
          if (x === 40) {
            shrinking.pop();
            shrinking.pop();
          }
          return false;
        });

        const clearIdx = [1, 2];
        let clearCount = 0;
        clearIdx.findLastIndex(() => {
          clearCount += 1;
          clearIdx.length = 0;
          return false;
        });

        const cleared = [1, 2, 3];
        const clearedRes = cleared.reduceRight((acc, x) => {
          cleared.length = 0;
          return acc + x;
        }, 0);

        const held: string[] = [\`a-\${1}\`, \`b-\${2}\`, \`c-\${3}\`];
        const kept = held.findLast((s) => {
          if (s === "b-2") {
            held.length = 0;
            return true;
          }
          return false;
        });

        log(
          \`h:\${joined} idx:\${lastW1}:\${lastW0}:\${managedIdx} row:\${lastPair?.[0] ?? -1}:\${lastPairIdx} mut:\${grownOrder}:\${growing.length}:\${shrinkSum}:\${shrinkCalls}:\${clearCount}:\${clearedRes}:\${kept ?? "-"}\`,
        );
      });
    `,
      4096,
    );
    expect(out).toBe("h:w1,w0,w1,w0, idx:3:2:2 row:4:2 mut:321:4:70:4:2:3:b-2");
  });
});

describe("array reverse methods on AVR", () => {
  const avrSource = wrap(`
    const xs: readonly u8[] = [1, 2, 3, 2, 1];
    program.spawn(async () => {
      const a = xs.lastIndexOf(2);
      const b = xs.lastIndexOf(2, -3);
      const c = xs.findLastIndex((x) => x > 1);
      const d = xs.findLast((x) => x > 1) ?? 0;
      const e = xs.reduceRight((acc, x) => acc + x, 0);
      log(\`\${a}:\${b}:\${c}:\${d}:\${e}\`);
    });
  `);

  test.skipIf(!avr)("compiles cleanly with avr-gcc for arduino-nano", async () => {
    await compiledC({ board: "arduino-nano", source: avrSource }, avr);
  });
});

describe("array reverse method diagnostics", () => {
  test.each([
    [
      "reduceRight without initial value",
      `program.spawn(async () => {
        const xs = [1, 2, 3];
        log(\`\${xs.reduceRight((a, b) => a + b)}\`);
      });`,
      "`reduceRight` needs an initial value",
    ],
    [
      "lastIndexOf on struct array",
      `interface Point { x: i32; y: i32; }
      program.spawn(async () => {
        const p: Point = { x: 1, y: 2 };
        const pts: Point[] = [p];
        log(\`\${pts.lastIndexOf(p)}\`);
      });`,
      "`lastIndexOf` compares objects by identity",
    ],
    [
      "unchecked findLast result",
      `program.spawn(async () => {
        const xs = [1, 2, 3];
        log(\`\${xs.findLast((v) => v > 1)}\`);
      });`,
      "may be `undefined`",
    ],
    [
      "async callback in findLastIndex",
      `program.spawn(async () => {
        const xs = [1, 2, 3];
        log(\`\${xs.findLastIndex(async (x) => x > 1)}\`);
      });`,
      "async",
    ],
    [
      "fourth parameter in reduceRight callback",
      `program.spawn(async () => {
        const xs = [1, 2, 3];
        log(\`\${xs.reduceRight((acc, x, i, arr) => acc + x + i + arr.length, 0)}\`);
      });`,
      "callbacks do not get the array itself",
    ],
    [
      "fractional fromIndex in lastIndexOf",
      `program.spawn(async () => {
        const xs = [1, 2, 3];
        const f: f32 = 1.5;
        log(\`\${xs.lastIndexOf(2, f)}\`);
      });`,
      "an index must be an integer",
    ],
  ])("rejects %s", async (_name, body, expected) => {
    const { diagnostics } = await compile({ board: "pico", source: wrap(body) });
    expect(diagnostics.some(({ message }) => message.includes(expected))).toBe(true);
  });
});
