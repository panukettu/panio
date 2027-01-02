import { describe, expect, test } from "bun:test";

import { compile, execute } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { f32, i32, u8 } from "@0xp/panio/hal";
import { Program, log, ms } from "@0xp/panio/std";
`;

function runApp(source: string): Promise<string> {
  return execute({
    board: "pico",
    source: `${PRELUDE}${source}`,
    harness: "test/compiler/arrays.c",
  });
}

describe("compile-time constant folding", () => {
  test("folds ternaries, logicals, comparisons, string +, and template literals at module level without heap", async () => {
    const source = `
      const MAJOR: number = 2;
      const MINOR: number = 5;
      const DEBUG: boolean = false;
      const EMPTY: string = "";
      const LABEL: string = "ok";
      const ZERO: number = 0;
      const NEG_ZERO: number = -0;
      const NAN_VAL: number = NaN;
      const MISSING: number | undefined = undefined;
      const ZERO_OPT: number | undefined = 0;
      const FALSE_OPT: boolean | undefined = false;
      const EMPTY_OPT: string | undefined = "";

      const VERSION = \`v\${MAJOR}.\${MINOR}\`;
      const BANNER = "rel=" + VERSION + " dbg=" + DEBUG + " z=" + NEG_ZERO + " n=" + (-7);
      const MIXED_PLUS = MAJOR + "-ok-" + true + "-" + Infinity + "-" + NAN_VAL;
      const ARRAY_LEN = MAJOR > 1 ? MINOR + 1 : 2;
      const FALLBACK_TEXT = EMPTY || VERSION;
      const ZERO_OR = ZERO || 9;
      const ZERO_NULLISH = ZERO_OPT ?? 9;
      const FALSE_NULLISH = FALSE_OPT ?? true;
      const EMPTY_NULLISH = EMPTY_OPT ?? "alt";
      const UNDEF_NULLISH = MISSING ?? 77;
      const UNDEF_OR = MISSING || 88;
      const AND_TRUTHY = MAJOR && 15;
      const AND_FALSY = ZERO && 15;
      const STR_AND = EMPTY && "no";
      const NOT_TRUTHY = !EMPTY && !ZERO && !NAN_VAL && !MISSING && !LABEL === false;

      const EQ_SAME = MAJOR === 2 && MINOR !== 3 && "ab" === "a" + "b" && DEBUG === !true;
      const EQ_EDGE =
        (NAN_VAL === NAN_VAL) === false &&
        (NAN_VAL !== NAN_VAL) === true &&
        (NEG_ZERO === 0) === true &&
        (MISSING === undefined) === true &&
        (MISSING !== 0) === true &&
        (MISSING == undefined) === true &&
        (MISSING != 0) === true;
      const REL_NUM = 1 < 2 && 2 <= 2 && 3 > 2 && 3 >= 3 && !(NAN_VAL < 1) && Infinity > 1_000_000;
      const REL_STR = "apple" < "banana" && "a" <= "a" && "z" > "a" && "b" >= "b" && EMPTY < "a";
      const TRUTHY_TERN =
        (ZERO ? 1 : 2) +
        (NAN_VAL ? 10 : 20) +
        (EMPTY ? 100 : 200) +
        (LABEL ? 1000 : 2000) +
        (MISSING ? 10_000 : 20_000);

      enum Topic {
        Base = "dev",
        Temp = \`\${Base}/temp\`,
      }

      enum Levels {
        Base = 1,
        Scaled = Base > 0 ? 10 : 20,
        Chosen = (ZERO || Scaled) + (MISSING ?? 5),
      }

      const PERIOD = DEBUG ? ms(10) : ms(50);

      const program = new Program(board, {
        state: {
          ver: VERSION,
          banner: BANNER,
          count: UNDEF_NULLISH,
          flag: EQ_SAME && EQ_EDGE && REL_NUM && REL_STR && NOT_TRUTHY,
        },
        devices: {},
      });

      program.every(PERIOD, () => {});

      program.spawn(async () => {
        const buf = new Uint8Array(ARRAY_LEN);
        const list: u8[] = new Array(ZERO_OR).fill(1);
        const localTpl = \`\${Topic.Temp}:\${Levels.Scaled}:\${Levels.Chosen}\`;
        log(
          \`\${program.state.ver}|\${program.state.banner}|\${MIXED_PLUS}|\${FALLBACK_TEXT}|\${buf.length}:\${list.length}\`,
        );
        log(
          \` |\${ZERO_NULLISH}:\${FALSE_NULLISH}:\${EMPTY_NULLISH === ""}:\${program.state.count}:\${UNDEF_OR}:\${AND_TRUTHY}:\${AND_FALSY}:\${STR_AND === ""}:\${program.state.flag}:\${TRUTHY_TERN}|\`,
        );
        log(localTpl);
      });
    `;

    const { diagnostics, output } = await compile({ board: "pico", source: `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
    const c = output?.source ?? "";
    expect(c).toContain('static const char text_0[] PANIO_PROGMEM = "v2.5";');
    expect(c).toContain(
      'static const char text_1[] PANIO_PROGMEM = "rel=v2.5 dbg=false z=0 n=-7";',
    );
    expect(c).toContain(
      "static panio_state_t g_state = {.ver = text_0, .banner = text_1, .count = 77, .flag = true};",
    );
    expect(c).toContain('PANIO_LOG_LIT("dev/temp:10:15")');
    expect(c).not.toContain("panio_text_build");
    expect(c.slice(c.indexOf("static void task_core0(void)"))).not.toContain("?");

    const out = await runApp(source);
    expect(out).toBe(
      "v2.5|rel=v2.5 dbg=false z=0 n=-7|2-ok-true-Infinity-NaN|v2.5|6:9 |0:false:true:77:88:15:0:true:true:21222|dev/temp:10:15",
    );
  });

  test("short-circuits untaken ternary and logical branches without runtime calls or branches", async () => {
    const source = `
      const FALSE: boolean = false;
      const TRUE: boolean = true;
      const ZERO: number = 0;
      const EMPTY: string = "";
      const MISSING: number | undefined = undefined;
      const ZERO_OPT: i32 | undefined = 0;
      const FALSE_OPT: boolean | undefined = false;
      const EMPTY_OPT: string | undefined = "";

      const program = new Program(board, { state: { hits: 0 as i32 }, devices: {} });

      function bump(): i32 {
        program.state.hits += 1;
        return 999;
      }

      function bumpFlag(): boolean {
        program.state.hits += 1;
        return true;
      }

      function pick(): i32 {
        return FALSE ? bump() : 42;
      }

      program.spawn(async () => {
        const a: i32 = FALSE ? bump() : 10;
        const b: i32 = TRUE ? 20 : bump();
        const c: i32 = ZERO ? bump() : 30;
        const d: i32 = EMPTY ? bump() : 40;
        const e: i32 = MISSING ? bump() : 50;
        const f: i32 = ZERO_OPT ?? bump();
        const g: boolean = FALSE_OPT ?? bumpFlag();
        const h: string = EMPTY_OPT ?? (bump() > 0 ? "bad" : "worse");
        const i: boolean = TRUE || bumpFlag();
        const j: boolean = FALSE && bumpFlag();
        let k: i32 = 0;
        k = FALSE ? bump() : 60;
        let condRan: i32 = 0;
        if (TRUE || bumpFlag()) {
          condRan += 1;
        }
        if (FALSE && bumpFlag()) {
          condRan += 10;
        }
        const sum: i32 = a + b + c + d + e + f + k + pick();
        log(\`sum=\${sum} g=\${g} h=\${h === ""} i=\${i} j=\${j} cond=\${condRan} hits=\${program.state.hits}\`);
      });
    `;

    const { diagnostics, output } = await compile({ board: "pico", source: `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
    expect(output?.source).not.toContain("fn_bump(");
    expect(output?.source).not.toContain("fn_bumpFlag(");

    const out = await runApp(source);
    expect(out).toBe("sum=252 g=false h=true i=true j=false cond=1 hits=0");
  });

  test("keeps fractional floats on runtime panio_text_f32 and formats large exact integers accurately", async () => {
    const source = `
      const FRAC = 1.12345;
      const POW33 = Math.pow(2, 33);
      const HUGE_F32 = Math.pow(10, 10);
      const program = new Program(board, { state: { f: 1.12345 as f32 }, devices: {} });

      program.spawn(async () => {
        const s = program.state;
        log(\`tpl=\${FRAC} rt=\${s.f} plus=\${"x=" + FRAC} fix=\${FRAC.toFixed(2)} p33=\${"a" + POW33} huge=\${HUGE_F32}\`);
      });
    `;

    const { diagnostics, output } = await compile({ board: "pico", source: `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
    expect(output?.source).toContain("panio_text_f32");

    const out = await runApp(source);
    expect(out).toBe("tpl=1.123 rt=1.123 plus=x=1.123 fix=1.12 p33=a8589934592 huge=10000000000");
  });

  test("preserves f32 provenance through folded ternary, logical, and mixed int/float expressions", async () => {
    const out = await runApp(`
      const TRUE: boolean = true;
      const FALSE: boolean = false;
      const ZERO: number = 0;
      const MISSING: number | undefined = undefined;
      const FLOAT_OPT: number | undefined = Math.sqrt(16);

      const K_TERN = TRUE ? Math.pow(10, 9) : 1;
      const K_MIXED = TRUE ? 1_000_000_000 : 0.5;
      const K_ANNOT: f32 = TRUE ? 1_000_000_000 : 0.5;
      const K_OR = ZERO || Math.pow(10, 9);
      const K_NULLISH = MISSING ?? Math.pow(10, 9);
      const K_AND = TRUE && Math.pow(10, 9);
      const K_KEEP_FLOAT = FLOAT_OPT ?? 1;
      const K_INT = FALSE ? 10 : 7;

      const { b: modB } = { b: 4 };

      const program = new Program(board, {
        state: {
          n: 3 as i32,
          g: TRUE ? Math.sqrt(16) : 1,
          h: ZERO || Math.sqrt(16),
          x: TRUE ? 1 : 0.5,
          m: K_INT,
        },
      });

      program.spawn(async () => {
        const { b } = { b: 4 };
        const { cnt } = { cnt: program.state.n };
        const p1 = program.state.n * K_TERN;
        const p2 = program.state.n * K_OR;
        const p3 = program.state.n * K_NULLISH;
        const p4 = program.state.n * K_AND;
        const p5 = K_KEEP_FLOAT / 8;
        const p6 = program.state.n * K_MIXED;
        const p7 = program.state.n * K_ANNOT;
        program.state.g = 0.5;
        program.state.h = 0.25;
        program.state.x = 0.5;
        log(
          \`\${p1.toFixed(0)}:\${p2.toFixed(0)}:\${p3.toFixed(0)}:\${p4.toFixed(0)}:\${p5}:\${p6.toFixed(0)}:\${p7.toFixed(0)}:\${program.state.g}:\${program.state.h}:\${program.state.x}:\${program.state.m}:\${modB}:\${b}:\${cnt}\`,
        );
      });
    `);
    expect(out).toBe(
      "3000000000:3000000000:3000000000:3000000000:0.5:3000000000:3000000000:0.5:0.25:0.5:7:4:4:3",
    );
  });

  test("does not fold fractional template or duration logical into static constants", async () => {
    const fracKept = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: {}, devices: {} });
        program.spawn(async () => {
          const s = \`v=\${1.12345}\`;
          log(s);
        });
      `,
    });
    expect(fracKept.diagnostics.some((d) => d.code === "DYNAMIC_ALLOC")).toBe(true);

    const durLogical = await compile({
      board: "pico",
      source: `${PRELUDE}
        const P = ms(10) ?? ms(20);
        const program = new Program(board, { state: {}, devices: {} });
        program.every(P, () => {});
      `,
    });
    expect(durLogical.diagnostics.some((d) => d.code === "NOT_CONSTANT")).toBe(true);
  });
});
