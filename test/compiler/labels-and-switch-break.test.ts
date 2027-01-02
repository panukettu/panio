import { describe, expect, test } from "bun:test";

import { compile, execute } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { i32 } from "@0xp/panio/hal";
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

describe("early switch break and labeled statements", () => {
  test("supports early break inside switch cases, fallthrough, default, and async cases", async () => {
    const out = await runApp(`
      const program = new Program(board, { state: {}, devices: {} });

      function classify(x: i32, stop: boolean): string {
        let out = "";
        switch (x) {
          case 1:
          case 2:
            out = "ab";
            if (stop) break;
            out = "ab-full";
            break;
          default:
            if (x < 0) {
              out = "neg";
              break;
            }
            out = "other";
            break;
          case 3:
            {
              out = "three";
              if (stop) break;
            }
            out = "three-full";
            break;
        }
        return out;
      }

      program.spawn(async () => {
        log(\`\${classify(1, true)},\${classify(2, false)},\${classify(3, true)},\${classify(3, false)},\${classify(-1, false)},\${classify(9, false)} \`);

        for (let k: i32 = 0; k < 3; k++) {
          switch (k) {
            case 0:
              await sleep(ms(5));
              if (k === 0) break;
              log("bad0 ");
              break;
            case 1:
              if (k === 1) {
                log("mid1 ");
                await sleep(ms(5));
                break;
              }
              log("bad1 ");
              break;
            default:
              await sleep(ms(5));
              log("def2");
              break;
          }
        }
      });
    `);
    expect(out).toBe("ab,ab-full,three,three-full,neg,other mid1 def2");
  });

  test("supports labeled break and continue across for, while, do...while, for...of, and stacked labels", async () => {
    const out = await runApp(`
      const program = new Program(board, { state: {}, devices: {} });

      function bump(v: i32): i32 {
        return v + 1;
      }

      program.spawn(async () => {
        const forHits: i32[] = [];
        outer: for (let i: i32 = 0; i < 4; i++) {
          for (let j: i32 = 0; j < 4; j++) {
            if (i === 1 && j === 1) continue outer;
            if (i === 3 && j === 1) break outer;
            forHits.push(i * 10 + j);
          }
          forHits.push(99);
        }

        const multiIncr: i32[] = [];
        step: for (let i: i32 = 0; i < 3; i = bump(i)) {
          for (let j: i32 = 0; j < 2; j++) {
            if (multiIncr.length < 16) multiIncr.push(i * 10 + j);
            if (j === 0) continue step;
          }
          if (multiIncr.length < 16) multiIncr.push(88);
        }

        const whileHits: i32[] = [];
        let wi: i32 = 0;
        wOuter: while (wi < 3) {
          wi += 1;
          let wj: i32 = 0;
          while (wj < 3) {
            wj += 1;
            if (wi === 2 && wj === 2) continue wOuter;
            if (wi === 3 && wj === 2) break wOuter;
            if (whileHits.length < 16) whileHits.push(wi * 10 + wj);
          }
        }

        const doHits: i32[] = [];
        let di: i32 = 0;
        dOuter: do {
          di += 1;
          for (let dj: i32 = 0; dj < 2; dj++) {
            if (doHits.length < 16) doHits.push(di * 10 + dj);
            if (di === 2) continue dOuter;
            if (di === 3) break dOuter;
          }
          if (doHits.length < 16) doHits.push(77);
        } while (di < 3);

        const ofHits: i32[] = [];
        const rows = [1, 2, 3, 4] as const;
        const cols = [10, 20, 30] as const;
        ofOuter: for (const r of rows) {
          for (const c of cols) {
            if (r === 2 && c === 20) continue ofOuter;
            if (r === 4 && c === 20) break ofOuter;
            ofHits.push(r + c);
          }
        }

        const stacked: i32[] = [];
        a: b: for (let i: i32 = 0; i < 4; i++) {
          for (let j: i32 = 0; j < 2; j++) {
            if (i === 1) continue a;
            if (i === 3) break b;
            stacked.push(i * 10 + j);
          }
        }

        // Reuse the same label name sequentially and match a local variable name.
        let reuse: i32 = 0;
        reuse: for (let i: i32 = 0; i < 3; i++) {
          reuse += 1;
          if (i === 1) break reuse;
        }
        reuse: for (let i: i32 = 0; i < 3; i++) {
          reuse += 10;
          if (i === 0) break reuse;
        }

        log(
          \`for:\${forHits.join(",")} multi:\${multiIncr.join(",")} while:\${whileHits.join(",")} do:\${doHits.join(",")} of:\${ofHits.join(",")} stack:\${stacked.join(",")} reuse:\${reuse}\`,
        );
      });
    `);
    expect(out).toBe(
      "for:0,1,2,3,99,10,20,21,22,23,99,30 multi:0,10,20 while:11,12,13,21,31 do:10,11,77,20,30 of:11,21,31,12,13,23,33,14 stack:0,1,20,21 reuse:12",
    );
  });

  test("supports labeled blocks, labeled if, labeled switch, and unlabeled break inside labeled block", async () => {
    const out = await runApp(`
      const program = new Program(board, { state: {}, devices: {} });

      program.spawn(async () => {
        const trace: i32[] = [];

        blk: {
          trace.push(1);
          if (trace.length === 1) break blk;
          trace.push(2);
        }

        let stopIf = true;
        condBlk: if (trace.length === 1) {
          trace.push(3);
          if (stopIf) break condBlk;
          trace.push(4);
        }

        // Unlabeled break inside a labeled block breaks the enclosing loop, not the block.
        for (let i: i32 = 0; i < 4; i++) {
          inner: {
            trace.push(10 + i);
            if (i === 1) break;
            if (i === 0) break inner;
            trace.push(99);
          }
          trace.push(20 + i);
        }

        // Labeled switch broken from an inner loop, and outer loop broken from end of switch case.
        sw: switch (trace.length) {
          case 5:
            for (let i: i32 = 0; i < 3; i++) {
              trace.push(30 + i);
              if (i === 1) break sw;
            }
            trace.push(88);
            break;
          default:
            trace.push(77);
            break;
        }

        outer: for (let i: i32 = 0; i < 4; i++) {
          switch (i) {
            case 0:
              trace.push(40);
              break;
            case 1:
              trace.push(41);
              break outer;
            default:
              trace.push(49);
              break;
          }
        }

        // Unlabeled break inside a labeled block inside a switch breaks the switch.
        switch (1) {
          case 1:
            guard: {
              trace.push(50);
              if (trace.length > 0) break;
              trace.push(51);
            }
            trace.push(52);
            break;
          default:
            break;
        }

        log(trace.join(","));
      });
    `);
    expect(out).toBe("1,3,10,20,11,30,31,40,41,50");
  });

  test("releases heap strings and arrays without leaks on early switch break and multi-scope labeled jumps", async () => {
    const out = await runApp(
      `
      const program = new Program(board, { state: {}, devices: {} });

      function makeRow(prefix: string, n: i32): string[] {
        const out: string[] = [];
        for (let i: i32 = 0; i < n; i++) {
          out.push(\`\${prefix}\${i}\`);
        }
        return out;
      }

      program.spawn(async () => {
        const picked: string[] = [];

        outer: for (let i: i32 = 0; i < 3; i++) {
          const outerTag = \`o\${i}\`;
          const rows = makeRow(outerTag, 3);
          for (const item of rows) {
            const copy = \`[\${item}]\`;
            switch (\`k\${i}\`) {
              case "k0": {
                const temp = \`tmp-\${copy}\`;
                if (item === "o01") {
                  picked.push(temp);
                  break;
                }
                picked.push(item);
                break;
              }
              case "k1": {
                const skipped = makeRow("skip", 2);
                picked.push(\`\${skipped[0]!}:\${copy}\`);
                continue outer;
              }
              default: {
                const tail = \`end-\${copy}\`;
                picked.push(tail);
                break outer;
              }
            }
            picked.push("after-sw");
          }
        }

        blk: {
          const held = makeRow("blk", 2);
          const s = \`\${held[0]!}-\${held[1]!}\`;
          picked.push(s);
          if (held.length === 2) break blk;
          picked.push("unreachable");
        }

        log(picked.join("|"));
      });
    `,
      8192,
    );
    expect(out).toBe(
      "o00|after-sw|tmp-[o01]|after-sw|o02|after-sw|skip0:[o10]|end-[o20]|blk0-blk1",
    );
  });

  test("preserves locals and loop state across await in labeled loops and switches", async () => {
    const out = await runApp(
      `
      const program = new Program(board, { state: {}, devices: {} });

      program.spawn(async () => {
        const out: string[] = [];

        const groups = ["a", "b", "c"] as const;
        outer: for (const g of groups) {
          let step: i32 = 0;
          while (step < 3) {
            await sleep(ms(5));
            step += 1;
            if (g === "b" && step === 2) continue outer;
            if (g === "c" && step === 2) break outer;
            out.push(\`\${g}\${step}\`);
          }
        }

        let round: i32 = 0;
        doLoop: do {
          round += 1;
          for (let j: i32 = 0; j < 2; j++) {
            await sleep(ms(5));
            out.push(\`d\${round}\${j}\`);
            if (round === 1) continue doLoop;
          }
        } while (round < 2);

        log(out.join(","));
      });
    `,
      4096,
    );
    expect(out).toBe("a1,a2,a3,b1,c1,d10,d20,d21");
  });

  test("tracks static array capacities accurately when labeled jumps skip resets", async () => {
    const out = await runApp(`
      const program = new Program(board, { state: { flag: true }, devices: {} });

      program.spawn(async () => {
        const xs: i32[] = [];
        outer: for (let i: i32 = 0; i < 4; i++) {
          for (let j: i32 = 0; j < 1; j++) {
            xs.push(i);
            if (program.state.flag) continue outer;
          }
          xs.length = 0;
        }

        const ys: i32[] = [];
        blk: {
          ys.push(1, 2, 3);
          if (program.state.flag) break blk;
          ys.length = 0;
        }
        ys.push(4);

        log(\`\${xs.join(",")}|\${ys.join(",")}\`);
      });
    `);
    expect(out).toBe("0,1,2,3|1,2,3,4");
  });

  test("handles blocking-loop and array-replacement analyses with labeled statements", async () => {
    const okLoop = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { limit: 3 }, devices: {} });
        program.spawn(async () => {
          let n: i32 = 0;
          outer: while (true) {
            for (let i: i32 = 0; i < 2; i++) {
              n += 1;
              if (n >= program.state.limit) break outer;
            }
          }
          log(\`\${n}\`);
        });
      `,
    });
    expect(okLoop.diagnostics).toEqual([]);

    const blocking = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: {}, devices: {} });
        program.spawn(async () => {
          while (true) {
            blk: {
              break blk;
            }
          }
        });
      `,
    });
    expect(blocking.diagnostics.some((d) => d.code === "BLOCKING_LOOP")).toBe(true);

    const replaced = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { xs: [1, 2], flag: true }, devices: {} });
        program.spawn(async () => {
          const old = program.state.xs;
          blk: {
            if (program.state.flag) {
              program.state.xs = [3, 4];
              break blk;
            }
          }
          log(\`\${old.length}\`);
        });
      `,
    });
    expect(replaced.diagnostics.some((d) => d.code === "ARRAY_REPLACED")).toBe(true);

    const fastHandler = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { fast: true }, devices: {} });
        program.every(ms(50), async () => {
          blk: {
            if (program.state.fast) break blk;
            await sleep(ms(200));
          }
        });
      `,
    });
    expect(fastHandler.diagnostics).toEqual([]);

    const slowAfterSwitch = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { mode: 1 as i32 }, devices: {} });
        program.every(ms(50), async () => {
          switch (program.state.mode) {
            case 1:
              log("a");
              break;
            default:
              log("b");
              break;
          }
          await sleep(ms(200));
        });
      `,
    });
    expect(slowAfterSwitch.diagnostics.some((d) => d.code === "SLOW_HANDLER")).toBe(true);

    const continueOuter = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: {}, devices: {} });
        program.spawn(async () => {
          outer: while (true) {
            await sleep(ms(10));
            let i: i32 = 0;
            while (true) {
              i += 1;
              if (i > 5) continue outer;
            }
          }
        });
      `,
    });
    expect(continueOuter.diagnostics).toEqual([]);
  });
});
