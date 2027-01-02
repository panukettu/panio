import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { getBoard } from "#boards";
import { doctor } from "#builder";
import { type CompileResult, compileProject } from "#compiler";

import { compile, compiledC, execute, runCommand } from "./c11.ts";

const ROOT = path.join(import.meta.dir, "../..");
const { toolchains } = await doctor({ boards: ["arduino-nano"] });
const avr = toolchains[0]?.installed?.root;

const PRELUDE = `import { board } from "@0xp/panio/board";
import type { bool, f32, i32, i8, u16, u32, u8 } from "@0xp/panio/hal";
import { Program, log } from "@0xp/panio/std";
`;

async function runApp(body: string, heapBytes?: number): Promise<string> {
  return execute({
    board: "pico",
    source: `${PRELUDE}${body}`,
    harness: heapBytes === undefined ? "test/compiler/arrays.c" : "test/compiler/array-heap.c",
    ...(heapBytes !== undefined && { heapBytes }),
  });
}

async function compileHttp(routeBody: string, heapBytes?: number): Promise<CompileResult> {
  const entry = "src/main.ts";
  const main = `import { board } from "@0xp/panio/board";
import { Program, Wifi } from "@0xp/panio/std";
import { HttpServer } from "@0xp/panio/std/http";
export const program = new Program(board, {
  state: {},
  devices: { wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi) },
});
program.spawn(async () => {
  const w = await program.devices.wifi.connect("home", "secret");
  if (!w.ok) return;
  const s = await program.devices.server.start();
  if (!s.ok) return;
});`;
  const route = `import type { f32, i32, u32 } from "@0xp/panio/hal";
import { Response, type Request } from "@0xp/panio/std/http";
${routeBody}`;
  return compileProject({
    board: getBoard("picow"),
    projectRoot: path.join(ROOT, "test/compiler/virtual"),
    entry,
    http: { prefix: "/api", routeFiles: ["conv.ts"], assets: [] },
    ...(heapBytes !== undefined && { heapBytes }),
    virtualFiles: { [entry]: main, "src/api/conv.ts": route },
  });
}

const HTTP_HARNESS = `#include "harness.h"

static void request(panio_rt_t *rt, const char *req) {
  mock_tcp_connect(0);
  mock_tcp_feed(0, req, (uint16_t)strlen(req));
  mock_run_for(rt, 50);
  fwrite(mock.tcp[0].tx.bytes, 1, mock.tcp[0].tx.len, stdout);
  fputs("\\n===\\n", stdout);
  mock.tcp[0].tx.len = 0;
}

int main(void) {
  mock_reset(0);
  panio_app_init();
  panio_rt_t *rt = panio_app_rt0();
  mock_run_for(rt, 50);
  request(rt, "GET /api/conv?tag=alpha HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n");
  return 0;
}
`;

const HTTP_INCLUDES = [
  "runtime/include",
  "runtime/rt",
  "runtime/http",
  "test/runtime",
  "test/compiler",
];

function httpCompileArgs(dir: string, binary: string): readonly string[] {
  return [
    ...["cc", "-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror", "-Wno-unused-function"],
    ...["-Os", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"],
    ...["-DPANIO_HOST_TEST", "-DPANIO_USE_WIFI=1", "-DPANIO_USE_HTTP=1"],
    ...[...HTTP_INCLUDES, dir].map((dirPath) => `-I${dirPath}`),
    ...["runtime/rt/panio_rt.c", "runtime/http/panio_http.c", "runtime/http/panio_json.c"],
    ...["test/compiler/malloc-heap.c", "test/runtime/mock_hal.c"],
    ...[path.join(dir, "harness.c"), path.join(dir, "app.c"), "-o", binary, "-lm"],
  ];
}

async function executeHttp(
  routeBody: string,
  heapBytes?: number,
): Promise<{ readonly body: string; readonly source: string }> {
  const { diagnostics, output } = await compileHttp(routeBody, heapBytes);
  if (output === undefined) {
    throw new Error(JSON.stringify(diagnostics, undefined, 2));
  }
  const dir = await mkdtemp(path.join(tmpdir(), "panio-http-conv-"));
  try {
    await Bun.write(path.join(dir, "panio_gen.h"), output.header);
    await Bun.write(path.join(dir, "app.c"), output.source);
    await Bun.write(path.join(dir, "harness.c"), HTTP_HARNESS);
    const binary = path.join(dir, "app");
    await runCommand(httpCompileArgs(dir, binary));
    const raw = await runCommand([binary]);
    const body = raw.split("\n===\n")[0]?.split("\r\n\r\n")[1] ?? "";
    return { body, source: output.source };
  } finally {
    await rm(dir, { recursive: true });
  }
}

describe("String.fromCharCode, String.fromCodePoint, String(), and Number()", () => {
  test("executes String.fromCharCode without heap across ASCII, BMP, surrogate pairs, lone surrogates, ToUint16 wrapping, and eval order", async () => {
    const body = `
      const program = new Program(board, {
        state: {
          a: 65 as u8,
          eAcute: 0x00e9 as u16,
          euro: 0x20ac as u16,
          hi: 0xd83d as u16,
          lo: 0xde00 as u16,
          negA: -65471 as i32,
          wrapB: 0x10042 as u32,
          fltC: 67.9 as f32,
          fltNegD: -65468.8 as f32,
          nanVal: Number.NaN,
          infVal: Number.POSITIVE_INFINITY,
          ninfVal: Number.NEGATIVE_INFINITY,
          step: 65 as i32,
        },
      });
      function nextCode(): i32 {
        const v = program.state.step;
        program.state.step += 1;
        return v;
      }
      function logAndCode(): i32 {
        log("[side]");
        return 90;
      }
      program.spawn(async () => {
        const s = program.state;
        const wideWrap = Number.MAX_SAFE_INTEGER - 65470;
        log(String.fromCharCode());
        log(String.fromCharCode(s.a));
        log("|");
        log(String.fromCharCode(s.a, s.eAcute, s.euro));
        log("|");
        log(String.fromCharCode(s.hi, s.lo));
        log("|");
        log(\`\${String.fromCharCode(s.hi)}:\${String.fromCharCode(s.lo)}:\${String.fromCharCode(s.hi, s.a)}:\${String.fromCharCode(s.lo, s.hi)}\`);
        log("|");
        log(String.fromCharCode(s.negA, s.wrapB, s.fltC, s.fltNegD, wideWrap));
        log("|");
        log(\`\${String.fromCharCode(s.nanVal).length}:\${String.fromCharCode(s.infVal).length}:\${String.fromCharCode(s.ninfVal).length}\`);
        log("|");
        log(String.fromCharCode(nextCode(), nextCode(), nextCode()));
        log("|");
        log(String.fromCharCode(65, logAndCode()));
      });
    `;

    // Verify without heap: only length on dynamic fromCharCode needs heap, so split pure no-heap check
    const noHeapBody = `
      const program = new Program(board, {
        state: {
          a: 65 as u8,
          eAcute: 0x00e9 as u16,
          euro: 0x20ac as u16,
          hi: 0xd83d as u16,
          lo: 0xde00 as u16,
          negA: -65471 as i32,
          wrapB: 0x10042 as u32,
          fltC: 67.9 as f32,
          fltNegD: -65468.8 as f32,
          step: 65 as i32,
        },
      });
      function nextCode(): i32 {
        const v = program.state.step;
        program.state.step += 1;
        return v;
      }
      function logAndCode(): i32 {
        log("[side]");
        return 90;
      }
      program.spawn(async () => {
        const s = program.state;
        const wideWrap = Number.MAX_SAFE_INTEGER - 65470;
        log(String.fromCharCode());
        log(String.fromCharCode(s.a));
        log("|");
        log(String.fromCharCode(s.a, s.eAcute, s.euro));
        log("|");
        log(String.fromCharCode(s.hi, s.lo));
        log("|");
        log(\`\${String.fromCharCode(s.hi)}:\${String.fromCharCode(s.lo)}:\${String.fromCharCode(s.hi, s.a)}:\${String.fromCharCode(s.lo, s.hi)}\`);
        log("|");
        log(String.fromCharCode(s.negA, s.wrapB, s.fltC, s.fltNegD, wideWrap));
        log("|");
        log(String.fromCharCode(nextCode(), nextCode(), nextCode()));
        log("|");
        log(String.fromCharCode(65, logAndCode()));
      });
    `;

    const { diagnostics, output } = await compile({
      board: "pico",
      source: `${PRELUDE}${noHeapBody}`,
    });
    expect(diagnostics).toEqual([]);
    expect(output?.source).not.toContain("panio_text_build");

    const noHeapOut = await runApp(noHeapBody);
    expect(noHeapOut).toBe("A|Aé€|😀|\uFFFD:\uFFFD:\uFFFDA:\uFFFD\uFFFD|ABCDA|ABC|[side]AZ");

    const heapOut = await runApp(body, 2048);
    expect(heapOut).toBe("A|Aé€|😀|\uFFFD:\uFFFD:\uFFFDA:\uFFFD\uFFFD|ABCDA|1:1:1|ABC|[side]AZ");
  });

  test("executes String.fromCodePoint without heap and guards invalid runtime code points", async () => {
    const body = `
      const program = new Program(board, {
        state: {
          a: 0x41 as u8,
          eAcute: 0x00e9 as u16,
          euro: 0x20ac as u16,
          emoji: 0x1f600 as u32,
          neg: -5 as i32,
          negSmall: -1 as i8,
          tooHigh: 0x110000 as u32,
          surrogate: 0xd800 as u16,
          fOk: 66.0 as f32,
          fFrac: 65.5 as f32,
          fNeg: -1.0 as f32,
          fHigh: 1114112.0 as f32,
          fNan: Number.NaN,
          fInf: Number.POSITIVE_INFINITY,
          step: 0 as i32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const wideBad = 0x100000041 + s.step;
        log(String.fromCodePoint());
        log(String.fromCodePoint(s.a, s.eAcute, s.euro, s.emoji, s.fOk));
        log("|");
        log(String.fromCodePoint(s.neg, s.negSmall, s.tooHigh, s.surrogate, wideBad));
        log("|");
        log(String.fromCodePoint(s.fFrac, s.fNeg, s.fHigh, s.fNan, s.fInf));
      });
    `;

    const { diagnostics, output } = await compile({ board: "pico", source: `${PRELUDE}${body}` });
    expect(diagnostics).toEqual([]);
    expect(output?.source).not.toContain("panio_text_build");

    const out = await runApp(body);
    expect(out).toBe("Aé€😀B|\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD|\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD");
  });

  test("handles heap-kept fromCharCode, fromCodePoint, and String() with zero leaks", async () => {
    const out = await runApp(
      `
      const program = new Program(board, {
        state: {
          hi: 0xd83d as u16,
          lo: 0xde00 as u16,
          cp: 0x1f600 as u32,
          n: -42 as i32,
          f: 3.14159 as f32,
          flag: true as bool,
          saved: "",
        },
      });
      function makeEmoji(cp: u32): string {
        return String.fromCodePoint(cp);
      }
      function fmtNum(v: i32): string {
        return String(v);
      }
      program.spawn(async () => {
        const s = program.state;
        const fromPair = String.fromCharCode(s.hi, s.lo);
        const fromCp = makeEmoji(s.cp);
        const fromN = fmtNum(s.n);
        const fromF = String(s.f);
        const optSome: i32 | undefined = s.flag ? s.n : undefined;
        const optNone: i32 | undefined = s.flag ? undefined : s.n;
        const optStrSome: string | undefined = s.flag ? fromPair : undefined;
        const optStrNone: string | undefined = s.flag ? undefined : fromPair;
        let acc = String.fromCharCode(65, 66);
        acc += String.fromCodePoint(0x21);
        acc += String(s.n);
        program.state.saved = String(s.n);
        const checks =
          fromPair === fromCp &&
          fromPair.length === 2 &&
          fromPair.charCodeAt(0) === 0xd83d &&
          fromPair.charCodeAt(1) === 0xde00 &&
          (fromCp.codePointAt(0) ?? 0) === 0x1f600 &&
          fromN === "-42" &&
          fromF === "3.142";
        log(
          \`\${fromPair}|\${acc}|\${program.state.saved}|\${String(optSome)}|\${String(optNone)}|\${String(optStrSome)}|\${String(optStrNone)}|\${checks}\`,
        );
        program.state.saved = "";
      });
    `,
      4096,
    );
    expect(out).toBe("😀|AB!-42|-42|-42|undefined|😀|undefined|true");
  });

  test("executes String() without heap for empty, string, symbol, bool, undefined, void, numbers in log/templates, and HTTP Response.json", async () => {
    const noHeapOut = await runApp(`
      type Mode = "auto" | "manual";
      const program = new Program(board, {
        state: {
          on: true as bool,
          off: false as bool,
          label: "flash",
          mode: "auto" as Mode,
          n: -7 as i32,
          u: 42 as u8,
          f: 2.5 as f32,
          calls: 0 as i32,
        },
      });
      function bump(): i32 {
        program.state.calls += 1;
        return program.state.calls;
      }
      program.spawn(async () => {
        const s = program.state;
        const empty = String();
        const sameFlash = String(s.label);
        const sameMode = String(s.mode);
        const bTrue = String(s.on);
        const bFalse = String(s.off);
        const u1 = String(undefined);
        const u2 = String(void 0);
        const u3 = String(void bump());
        const optBoolT: bool | undefined = s.on ? s.on : undefined;
        const optBoolN: bool | undefined = s.off ? s.on : undefined;
        const optMode: Mode | undefined = s.on ? s.mode : undefined;
        const optModeN: Mode | undefined = s.off ? s.mode : undefined;
        const optNum: i32 | undefined = s.on ? s.n : undefined;
        const optNumN: i32 | undefined = s.off ? s.n : undefined;
        log(\`\${empty}:\${sameFlash}:\${sameMode}:\${bTrue}:\${bFalse}:\${u1}:\${u2}:\${u3} \`);
        log(\`\${String(optBoolT)}:\${String(optBoolN)}:\${String(optMode)}:\${String(optModeN)} \`);
        log(\`\${String(optNum)}:\${String(optNumN)}:\${String(s.n)}:\${String(s.u)}:\${String(s.f)} \`);
        log(String(\`wrap-\${s.u}\`));
        log("|");
        log(\`\${String(s.on ? s.u : undefined)}:\${String(s.off ? s.u : undefined)}:calls=\${s.calls}\`);
      });
    `);
    expect(noHeapOut).toBe(
      ":flash:auto:true:false:undefined:undefined:undefined true:undefined:auto:undefined -7:undefined:-7:42:2.5 wrap-42|42:undefined:calls=1",
    );

    const http = await executeHttp(`
      export function GET(req: Request): Response {
        const tag = req.query("tag") ?? "none";
        const c1: i32 = 65 + tag.length;
        const cp: u32 = 0x1f600;
        const f: f32 = 1.25;
        return Response.json({
          tag: String(tag),
          num: String(c1),
          flt: String(f),
          ok: String(c1 > 0),
          ch: String.fromCharCode(c1, 33),
          emoji: String.fromCodePoint(cp),
        });
      }
    `);
    expect(JSON.parse(http.body)).toEqual({
      tag: "alpha",
      num: "70",
      flt: "1.25",
      ok: "true",
      ch: "F!",
      emoji: "😀",
    });
    expect(http.source).not.toContain("panio_text_build");

    const orderBody = (keep: boolean) => `
      const program = new Program(board, { state: { hits: 0 as i32, flag: true as bool } });
      function bump(delta: i32 = 1): i32 {
        program.state.hits += delta;
        return program.state.hits;
      }
      program.spawn(async () => {
        const s = program.state;
        log(\`\${String(s.flag ? bump(1) : bump(10))}:\${s.hits}|\`);
        log(\`\${String(s.flag ? bump(1) : bump(10))}:\${bump(1)}|\`);
        log(String(bump(1) > 0 ? 7 : 8) + ":" + s.hits);
        ${keep ? "const kept = String(s.hits); log(`:${kept}`);" : ""}
      });
    `;
    expect(await runApp(orderBody(false))).toBe("1:1|2:3|7:4");
    expect(await runApp(orderBody(true), 4096)).toBe("1:1|2:3|7:4:4");
  });

  test("preserves borrowed-text tracking through String(line) on UART readLine", async () => {
    const uartApp = (body: string) => `import { board } from "@0xp/panio/board";
import { Program, Uart, log } from "@0xp/panio/std";
const port = new Uart(board.uart0, { tx: board.pins.GP0, rx: board.pins.GP1 });
const program = new Program(board, { state: { name: "-" as string }, devices: { port } });
const { state } = program;
program.spawn(async () => { ${body} });
`;

    // Escaping to state without heap MUST report BORROWED_TEXT
    const escaped = await compile({
      board: "pico",
      source: uartApp(
        "const line = await port.readLine(); if (line.ok) state.name = String(line.value);",
      ),
    });
    expect(escaped.diagnostics.some((d) => d.code === "BORROWED_TEXT")).toBe(true);

    // Consuming immediately without heap compiles cleanly
    const consumed = await compile({
      board: "pico",
      source: uartApp("const line = await port.readLine(); if (line.ok) log(String(line.value));"),
    });
    expect(consumed.diagnostics).toEqual([]);

    // Keeping with heap compiles and runs cleanly
    const out = await execute({
      board: "pico",
      harness: "test/compiler/serial.c",
      heapBytes: 4096,
      source: uartApp(`
        const a = await port.readLine();
        if (a.ok) state.name = String(a.value);
        const b = await port.readLine();
        if (!a.ok || !b.ok) return;
        log(String(a.value)); log(","); log(String(b.value)); log(","); log(state.name);
        state.name = "";
      `),
    });
    expect(out).toBe("ok,no,ok|");
  });

  test("executes Number() across empty, numeric types, bool, undefined, void, optionals, and conditionals", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          b: 7 as u8,
          s: -42 as i32,
          u: 3000000000 as u32,
          f: 1.5 as f32,
          nz: -0.0 as f32,
          t: true as bool,
          fl: false as bool,
          idx: 0 as i32,
          oob: 5 as i32,
          calls: 0 as i32,
        },
      });
      function bump(): i32 {
        program.state.calls += 1;
        return program.state.calls;
      }
      program.spawn(async () => {
        const s = program.state;
        const arr: i32[] = [99];
        const n0 = Number();
        const nb: u8 = Number(s.b);
        const ns: i32 = Number(s.s);
        const nu: u32 = Number(s.u);
        const nf: f32 = Number(s.f);
        const nTrue: u8 = Number(s.t);
        const nFalse: u8 = Number(s.fl);
        const nUndef = Number(undefined);
        const nVoid = Number(void bump());
        const nCommaUndef = Number((bump(), undefined));
        const nCommaStr = Number((bump(), "12"));
        const optNSome: i32 | undefined = s.t ? s.s : undefined;
        const optNNone: i32 | undefined = s.fl ? s.s : undefined;
        const optFSome: f32 | undefined = s.t ? s.f : undefined;
        const optBSomeT: bool | undefined = s.t ? s.t : undefined;
        const optBSomeF: bool | undefined = s.t ? s.fl : undefined;
        const optBNone: bool | undefined = s.fl ? s.t : undefined;
        const condSome = Number(s.t ? s.b : undefined);
        const condNone = Number(s.fl ? s.b : undefined);
        log(
          \`\${n0}:\${nb}:\${ns}:\${nu}:\${nf}:\${Object.is(Number(s.nz), -0)}:\${nTrue}:\${nFalse} \`,
        );
        log(
          \`\${Number.isNaN(nUndef)}:\${Number.isNaN(nVoid)}:\${Number.isNaN(nCommaUndef)}:\${nCommaStr} \`,
        );
        log(
          \`\${Number(optNSome)}:\${Number.isNaN(Number(optNNone))}:\${Number(optFSome)}:\${Number(arr[s.idx])}:\${Number.isNaN(Number(arr[s.oob]))} \`,
        );
        log(
          \`\${Number(optBSomeT)}:\${Number(optBSomeF)}:\${Number.isNaN(Number(optBNone))}:\${condSome}:\${Number.isNaN(condNone)}:calls=\${s.calls}\`,
        );
      });
    `);
    expect(out).toBe(
      "0:7:-42:3000000000:1.5:true:1:0 true:true:true:12 -42:true:1.5:99:true 1:0:true:7:true:calls=3",
    );
  });

  test("folds constant String.fromCharCode, String.fromCodePoint, String(), and Number() into flash without heap", async () => {
    const source = `
      const FC_EMPTY = String.fromCharCode();
      const FC_ASCII = String.fromCharCode(72, 105);
      const FC_PAIR = String.fromCharCode(0xd83d, 0xde00);
      const FC_WRAP = String.fromCharCode(65601.9, -65470);
      const CP_EMPTY = String.fromCodePoint();
      const CP_MIX = String.fromCodePoint(0x41, 0x00e9, 0x20ac, 0x1f600);
      const S_EMPTY = String();
      const S_STR = String("hi");
      const S_BOOL = String(true);
      const S_INT = String(-42);
      const S_UNDEF = String(undefined);
      const S_VOID = String(void 0);
      const S_NAN = String(NaN);
      const S_INF = String(Infinity);
      const N_EMPTY = Number();
      const N_INT = Number(42);
      const N_TRUE = Number(true);
      const N_FALSE = Number(false);
      const N_STR = Number("16");
      const N_BLANK = Number("  ");
      const N_HEX = Number("0xff");
      const N_FLT = Number("3.5");
      const N_BAD = Number("abc");
      const N_UNDEF = Number(undefined);
      const N_VOID = Number(void 0);
      const F_CONST: f32 = 3;
      const N_F32 = Number(F_CONST);

      enum Folded {
        A = Number("10"),
        B = A + Number(true),
      }

      const program = new Program(board, {
        state: {
          hi: FC_ASCII,
          pair: FC_PAIR,
          cp: CP_MIX,
          sInt: S_INT,
          sUndef: S_UNDEF,
          nHex: N_HEX,
        },
      });

      program.spawn(async () => {
        const buf = new Uint8Array(Number("4"));
        const fracRuntime = String(3.14159);
        log(
          \`\${FC_EMPTY}:\${program.state.hi}:\${program.state.pair}:\${FC_WRAP}:\${CP_EMPTY}:\${program.state.cp} \`,
        );
        log(
          \`\${S_EMPTY}:\${S_STR}:\${S_BOOL}:\${program.state.sInt}:\${program.state.sUndef}:\${S_VOID}:\${S_NAN}:\${S_INF} \`,
        );
        log(
          \`\${N_EMPTY}:\${N_INT}:\${N_TRUE}:\${N_FALSE}:\${N_STR}:\${N_BLANK}:\${program.state.nHex}:\${N_FLT}:\${Number.isNaN(N_BAD)}:\${Number.isNaN(N_UNDEF)}:\${Number.isNaN(N_VOID)}:\${N_F32}:\${Folded.B}:\${buf.length}:\${fracRuntime}\`,
        );
      });
    `;

    // Check pure constant folding (without fractional String(3.14159) which stays runtime)
    const pureSource = source.replace(
      "const fracRuntime = String(3.14159);",
      'const fracRuntime = "ok";',
    );
    const { diagnostics, output } = await compile({
      board: "pico",
      source: `${PRELUDE}${pureSource}`,
    });
    expect(diagnostics).toEqual([]);
    const c = output?.source ?? "";
    expect(c).toContain('"Hi"');
    expect(c).toContain('"-42"');
    expect(c).toContain('"undefined"');
    expect(c).not.toContain("panio_text_build");
    expect(c).not.toContain("panio_text_codepoint");
    expect(c).not.toContain("panio_text_char_codes");

    const pureOut = await runApp(pureSource);
    expect(pureOut).toBe(
      ":Hi:😀:AB::Aé€😀 :hi:true:-42:undefined:undefined:NaN:Infinity 0:42:1:0:16:0:255:3.5:true:true:true:3:11:4:ok",
    );

    // Fractional float in String(3.14159) stays runtime panio_text_f32 (needs heap if kept, works in log without heap)
    const fracNoHeap = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board);
        program.spawn(async () => { log(String(3.14159)); });
      `,
    });
    expect(fracNoHeap.diagnostics).toEqual([]);
    expect(fracNoHeap.output?.source).toContain("panio_text_f32");
    expect(
      await runApp(`
        const program = new Program(board);
        program.spawn(async () => { log(String(3.14159)); });
      `),
    ).toBe("3.142");

    // Constant lone surrogate skips folding so runtime emits U+FFFD consistently
    const loneSurrogate = await runApp(`
      const program = new Program(board);
      program.spawn(async () => { log(String.fromCharCode(0xd83d)); });
    `);
    expect(loneSurrogate).toBe("\uFFFD");
  });

  test.each([
    [
      "String.fromCodePoint negative constant",
      `const program = new Program(board);
      program.spawn(async () => { log(String.fromCodePoint(-1)); });`,
      "NUMBER_RANGE",
    ],
    [
      "String.fromCodePoint > 0x10FFFF constant",
      `const program = new Program(board);
      program.spawn(async () => { log(String.fromCodePoint(0x110000)); });`,
      "NUMBER_RANGE",
    ],
    [
      "String.fromCodePoint non-integer constant",
      `const program = new Program(board);
      program.spawn(async () => { log(String.fromCodePoint(1.5)); });`,
      "NUMBER_RANGE",
    ],
    [
      "String.fromCodePoint NaN constant",
      `const program = new Program(board);
      program.spawn(async () => { log(String.fromCodePoint(Number.NaN)); });`,
      "NUMBER_RANGE",
    ],
    [
      "String.fromCodePoint Infinity constant",
      `const program = new Program(board);
      program.spawn(async () => { log(String.fromCodePoint(Number.POSITIVE_INFINITY)); });`,
      "NUMBER_RANGE",
    ],
    [
      "String.fromCodePoint bad constant kept without heap reports NUMBER_RANGE",
      `const program = new Program(board);
      program.spawn(async () => { const s = String.fromCodePoint(-1); log(s); });`,
      "NUMBER_RANGE",
    ],
    [
      "module-level bad String.fromCodePoint constant",
      `const BAD = String.fromCodePoint(0x110000);
      const program = new Program(board);
      program.spawn(async () => { log(BAD); });`,
      "NUMBER_RANGE",
    ],
    [
      "kept String.fromCharCode without heap",
      `const program = new Program(board, { state: { c: 65 as u8 } });
      program.spawn(async () => { const s = String.fromCharCode(program.state.c); log(s); });`,
      "DYNAMIC_ALLOC",
    ],
    [
      "kept String.fromCodePoint without heap",
      `const program = new Program(board, { state: { cp: 65 as u32 } });
      program.spawn(async () => { const s = String.fromCodePoint(program.state.cp); log(s); });`,
      "DYNAMIC_ALLOC",
    ],
    [
      "kept String(num) without heap",
      `const program = new Program(board, { state: { n: 42 as i32 } });
      program.spawn(async () => { const s = String(program.state.n); log(s); });`,
      "DYNAMIC_ALLOC",
    ],
    [
      "kept String(optNum) without heap",
      `const program = new Program(board, { state: { n: 42 as i32, flag: true as bool } });
      program.spawn(async () => {
        const opt: i32 | undefined = program.state.flag ? program.state.n : undefined;
        const s = String(opt);
        log(s);
      });`,
      "DYNAMIC_ALLOC",
    ],
    [
      "String(struct)",
      `interface P { x: i32; }
      const program = new Program(board);
      program.spawn(async () => { const p: P = { x: 1 }; log(String(p)); });`,
      "UNSUPPORTED",
    ],
    [
      "String(array)",
      `const program = new Program(board);
      program.spawn(async () => { const xs: i32[] = [1, 2]; log(String(xs)); });`,
      "UNSUPPORTED",
    ],
    [
      "String(object literal)",
      `const program = new Program(board);
      program.spawn(async () => { log(String({ x: 1 })); });`,
      "UNSUPPORTED",
    ],
    [
      "Number(runtime string)",
      `const program = new Program(board, { state: { s: "42" } });
      program.spawn(async () => { log(\`\${Number(program.state.s)}\`); });`,
      "UNSUPPORTED",
    ],
    [
      "Number(optional string)",
      `const program = new Program(board, { state: { s: "42", flag: true as bool } });
      program.spawn(async () => {
        const opt: string | undefined = program.state.flag ? program.state.s : undefined;
        log(\`\${Number(opt)}\`);
      });`,
      "UNSUPPORTED",
    ],
    [
      "Number(struct)",
      `interface P { x: i32; }
      const program = new Program(board);
      program.spawn(async () => { const p: P = { x: 1 }; log(\`\${Number(p)}\`); });`,
      "UNSUPPORTED",
    ],
    [
      "Number(array)",
      `const program = new Program(board);
      program.spawn(async () => { const xs: i32[] = [1]; log(\`\${Number(xs)}\`); });`,
      "UNSUPPORTED",
    ],
    [
      "new String()",
      `const program = new Program(board);
      program.spawn(async () => { const s = new String("hi"); log(\`\${Boolean(s)}\`); });`,
      "UNSUPPORTED",
    ],
    [
      "new Number()",
      `const program = new Program(board);
      program.spawn(async () => { const n = new Number(42); log(\`\${Boolean(n)}\`); });`,
      "UNSUPPORTED",
    ],
    [
      "String.fromCharCode spread",
      `const program = new Program(board);
      program.spawn(async () => { const xs: u16[] = [65, 66]; log(String.fromCharCode(...xs)); });`,
      "UNSUPPORTED",
    ],
    [
      "String.fromCodePoint spread",
      `const program = new Program(board);
      program.spawn(async () => { const xs: u32[] = [65, 66]; log(String.fromCodePoint(...xs)); });`,
      "UNSUPPORTED",
    ],
  ])("reports %s (%s)", async (_, body, code) => {
    const { diagnostics } = await compile({ board: "pico", source: `${PRELUDE}${body}` });
    expect(diagnostics.some((d) => d.code === code)).toBe(true);
  });

  test.skipIf(avr === undefined)("compiles cleanly with avr-gcc for arduino-nano", async () => {
    const source = `${PRELUDE}
      const HI = String.fromCharCode(72, 105);
      const CP = String.fromCodePoint(0x41, 0x1f600);
      const N_CONST = Number("42");
      const program = new Program(board, {
        state: {
          c: 65 as u8,
          hi: 0xd83d as u16,
          lo: 0xde00 as u16,
          cp: 0x1f600 as u32,
          f: 65.5 as f32,
          n: -7 as i32,
          flag: true as bool,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const wide = Number.MAX_SAFE_INTEGER - s.c;
        const optN: i32 | undefined = s.flag ? s.n : undefined;
        const optB: bool | undefined = s.flag ? s.flag : undefined;
        const nVal = Number(s.n) + Number(s.flag) + N_CONST;
        const optNumVal = Number(optN);
        const optBoolVal = Number(optB);
        log(\`\${HI}:\${CP}:\${String.fromCharCode(s.c, s.f)}:\${String.fromCharCode(s.hi, s.lo)}\`);
        log(\`\${String.fromCodePoint(s.cp, s.f, wide)}:\${String(s.n)}:\${String(s.flag)}:\${String(optN)}\`);
        log(\`\${nVal}:\${optNumVal}:\${optBoolVal}:\${String(undefined)}\`);
      });
    `;
    const c = await compiledC({ board: "arduino-nano", source }, avr);
    expect(c).toContain("panio_to_u16_f32");
    expect(c).toContain("panio_text_char_codes");
    expect(c).toContain("panio_text_codepoint");
    expect(c).toContain("panio_text_codepoint_f32");
    expect(c).toContain("panio_text_codepoint_i64");
  });
});
