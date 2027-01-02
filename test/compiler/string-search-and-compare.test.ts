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
import type { f32, i32, u32 } from "@0xp/panio/hal";
import { Program, log } from "@0xp/panio/std";
const program = new Program(board, { state: { calls: 0, text: "hello" }, devices: {} });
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
  const route = `import type { i32 } from "@0xp/panio/hal";
import { Response, type Request } from "@0xp/panio/std/http";
${routeBody}`;
  return compileProject({
    board: getBoard("picow"),
    projectRoot: path.join(ROOT, "test/compiler/virtual"),
    entry,
    http: { prefix: "/api", routeFiles: ["info.ts"], assets: [] },
    ...(heapBytes !== undefined && { heapBytes }),
    virtualFiles: { [entry]: main, "src/api/info.ts": route },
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
  request(rt, "POST /api/info?q=ababa&tag=v2 HTTP/1.1\\r\\nHost: x\\r\\nX-Role: admin!\\r\\nContent-Length: 9\\r\\n\\r\\nbody-test");
  request(rt, "POST /api/info?q=zebra HTTP/1.1\\r\\nHost: x\\r\\nContent-Length: 4\\r\\n\\r\\nping");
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

async function executeHttpJson(
  routeBody: string,
  heapBytes?: number,
): Promise<{ readonly bodies: readonly unknown[]; readonly source: string }> {
  const { diagnostics, output } = await compileHttp(routeBody, heapBytes);
  if (output === undefined) {
    throw new Error(JSON.stringify(diagnostics, undefined, 2));
  }
  const dir = await mkdtemp(path.join(tmpdir(), "panio-http-str-"));
  try {
    await Bun.write(path.join(dir, "panio_gen.h"), output.header);
    await Bun.write(path.join(dir, "app.c"), output.source);
    await Bun.write(path.join(dir, "harness.c"), HTTP_HARNESS);
    const binary = path.join(dir, "app");
    await runCommand(httpCompileArgs(dir, binary));
    const raw = await runCommand([binary]);
    const bodies = raw
      .split("\n===\n")
      .slice(0, 2)
      .map((response) => JSON.parse(response.split("\r\n\r\n")[1] ?? ""));
    return { bodies, source: output.source };
  } finally {
    await rm(dir, { recursive: true });
  }
}

describe("string search, code units, and relational comparisons", () => {
  test("indexOf and lastIndexOf handle flash strings, symbols, overlaps, empty needles, and compile-time folding", async () => {
    const out = await runApp(`
      type Mode = "zebra" | "alpha" | "manual";
      const F_IO = "ababa".indexOf("aba", 1);
      const F_LIO = "ababa".lastIndexOf("aba", 1);
      const F_LIO_NAN = "abc".lastIndexOf("c", NaN);
      const F_CC = "ABC".charCodeAt(1);
      const F_CC_NAN = Number.isNaN("ABC".charCodeAt(9));

      function check(s: string, needle: string): void {
        log(\`\${s.indexOf(needle)}:\${s.lastIndexOf(needle)} \`);
      }

      function checkSym(m: Mode, s: string): void {
        log(\`\${m.indexOf("a")}:\${m.lastIndexOf("a")}:\${s.indexOf(m)}:\${s.lastIndexOf(m)} \`);
      }

      program.spawn(async () => {
        log(\`fold:\${F_IO}:\${F_LIO}:\${F_LIO_NAN}:\${F_CC}:\${F_CC_NAN} \`);
        check("ababa", "aba");
        check("ababa", "x");
        check("ababa", "");
        check("", "");
        check("", "a");
        const m1: Mode = "manual";
        const m2: Mode = "alpha";
        checkSym(m1, "manual-manual");
        checkSym(m2, "beta");

        const t = program.state.calls === 0 ? "hello world" : "";
        let h1: i32 = 0;
        let h2: i32 = 0;
        for (let i: i32 = 0; i < t.length; i++) {
          h1 = (h1 * 31 + (t.charCodeAt(i) | 0)) | 0;
          h2 = (h2 * 31 + ((t.codePointAt(i) ?? 0) | 0)) | 0;
        }
        log(\`hash:\${h1}:\${h2}\`);
      });
    `);
    expect(out).toBe(
      "fold:2:0:2:66:true 0:2 -1:-1 0:5 0:0 -1:-1 1:4:0:7 0:4:-1:-1 hash:1794106052:1794106052",
    );
  });

  test("indexOf and lastIndexOf match JS position edge cases including NaN, negatives, floats, infinities, and optionals", async () => {
    const out = await runApp(`
      function checkPos(s: string, optPos?: i32): void {
        const xs: i32[] = [2];
        const oob = program.state.calls + 9;
        const flt: f32 = 1.9;
        const negFlt: f32 = -1.9;
        const nanVal: f32 = 0 / program.state.calls;
        const infVal: f32 = Infinity;
        const nInfVal: f32 = -Infinity;
        const bigU: u32 = 100000;
        const flag = program.state.calls > 0;
        log(
          \`io:\${s.indexOf("aba", 0)}:\${s.indexOf("aba", 1)}:\${s.indexOf("aba", 2)}:\${s.indexOf("aba", 3)}:\${s.indexOf("a", -5)}:\${s.indexOf("a", nanVal)}:\${s.indexOf("a", nInfVal)}:\${s.indexOf("a", infVal)}:\${s.indexOf("a", bigU)}:\${s.indexOf("", 99)}:\${s.indexOf("", -2)}:\${s.indexOf("", nanVal)}:\${s.indexOf("ba", flt)}:\${s.indexOf("a", negFlt)}:\${s.indexOf("aba", optPos)}:\${s.indexOf("aba", xs[0])}:\${s.indexOf("a", xs[oob])}:\${s.indexOf("a", undefined)}:\${s.indexOf("aba", flag ? 3 : undefined)} \`,
        );
        log(
          \`lio:\${s.lastIndexOf("aba")}:\${s.lastIndexOf("aba", 2)}:\${s.lastIndexOf("aba", 1)}:\${s.lastIndexOf("aba", 0)}:\${s.lastIndexOf("aba", -5)}:\${s.lastIndexOf("b", -5)}:\${s.lastIndexOf("a", nanVal)}:\${s.lastIndexOf("a", undefined)}:\${s.lastIndexOf("a", infVal)}:\${s.lastIndexOf("a", nInfVal)}:\${s.lastIndexOf("b", nInfVal)}:\${s.lastIndexOf("a", bigU)}:\${s.lastIndexOf("", 99)}:\${s.lastIndexOf("", 1)}:\${s.lastIndexOf("", -5)}:\${s.lastIndexOf("", nanVal)}:\${s.lastIndexOf("aba", flt)}:\${s.lastIndexOf("aba", negFlt)}:\${s.lastIndexOf("aba", optPos)}:\${s.lastIndexOf("a", xs[oob])}:\${s.lastIndexOf("aba", flag ? 0 : undefined)}\`,
        );
      }

      program.spawn(async () => {
        checkPos("ababa", 2);
      });
    `);
    expect(out).toBe(
      "io:0:2:2:-1:0:0:0:-1:-1:5:0:0:1:0:2:2:0:0:0 lio:2:2:0:0:0:-1:4:4:4:0:-1:4:5:1:0:5:0:0:2:4:2",
    );
  });

  test("maps UTF-16 indices and decodes charCodeAt and codePointAt across ASCII, multibyte UTF-8, and emoji surrogate pairs", async () => {
    const out = await runApp(`
      function getCp(s: string, idx: i32): u32 | undefined {
        return s.codePointAt(idx);
      }

      function checkUtf(cafe: string, euro: string, em: string, em2: string): void {
        const nanVal: f32 = 0 / program.state.calls;
        const negHalf: f32 = -0.5;
        const infVal: f32 = Infinity;
        const nInfVal: f32 = -Infinity;
        log(
          \`idx:\${cafe.indexOf("é")}:\${cafe.lastIndexOf("é")}:\${euro.indexOf("b")}:\${em.indexOf("😀", 1)}:\${em.indexOf("😀", 2)}:\${em.indexOf("b", 2)}:\${em.indexOf("", 2)}:\${em2.lastIndexOf("😀")}:\${em2.lastIndexOf("😀", 3)}:\${em2.lastIndexOf("😀", 1)}:\${em2.lastIndexOf("😀", 0)}:\${em.lastIndexOf("", 2)} \`,
        );
        const c0 = em.charCodeAt(0);
        const c1 = em.charCodeAt(1);
        const c2 = em.charCodeAt(2);
        const c3 = em.charCodeAt(3);
        const cOob = em.charCodeAt(4);
        log(
          \`cc:\${c0 === 97}:\${c0}:\${c1}:\${c2}:\${c3}:\${Number.isNaN(cOob)}:\${Number.isNaN(em.charCodeAt(-1))}:\${Number.isNaN(em.charCodeAt(infVal))}:\${Number.isNaN(em.charCodeAt(nInfVal))}:\${em.charCodeAt(nanVal)}:\${em.charCodeAt(negHalf)}:\${em.charCodeAt(1.9)}:\${cafe.charCodeAt(3)}:\${euro.charCodeAt(1)} \`,
        );
        const cp1 = getCp(em, 1);
        const cp4 = getCp(em, 4);
        let narrowed: u32 = 0;
        if (cp1 !== undefined) {
          narrowed = cp1;
        }
        log(
          \`cp:\${em.codePointAt(0) ?? 0}:\${narrowed}:\${em.codePointAt(2) ?? 0}:\${em.codePointAt(3)!}:\${cp4 === undefined}:\${em.codePointAt(-1) ?? 0}:\${em.codePointAt(infVal) ?? 0}:\${em.codePointAt(nanVal) ?? 0}:\${em.codePointAt(negHalf) ?? 0}:\${em.codePointAt(1.9) ?? 0}:\${em.codePointAt(1) === 128512}:\${cafe.codePointAt(3) ?? 0}:\${euro.codePointAt(1) ?? 0}\`,
        );
      }

      program.spawn(async () => {
        checkUtf("café", "a€b", "a😀b", "a😀b😀c");
      });
    `);
    expect(out).toBe(
      "idx:3:3:2:1:-1:3:2:4:1:1:-1:2 cc:true:97:55357:56832:98:true:true:true:true:97:97:55357:233:8364 cp:97:128512:56832:98:true:0:0:97:97:128512:true:233:8364",
    );
  });

  test("compares strings in exact JS UTF-16 code unit order including symbols, surrogate pairs vs U+E000, and Array.sort", async () => {
    const out = await runApp(`
      type Mode = "zebra" | "alpha" | "middle";

      function cmp(a: string, b: string): void {
        log(\`\${a < b}:\${a <= b}:\${a > b}:\${a >= b} \`);
      }

      function cmpSym(a: Mode, b: Mode): void {
        log(\`\${a < b}:\${a <= b}:\${a > b}:\${a >= b} \`);
      }

      program.spawn(async () => {
        cmp("apple", "banana");
        cmp("apple", "apple");
        cmp("ab", "abc");
        cmp("", "a");
        cmp("😀", "\\uE000");
        const mZ: Mode = "zebra";
        const mA: Mode = "alpha";
        const mM: Mode = "middle";
        cmpSym(mA, mZ);
        cmpSym(mZ, mM);
        cmpSym(mM, mM);

        const names: string[] = ["\\uE000", "zebra", "😀", "alpha", "café", "cafe"];
        names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        log(\`sorted:\${names.join(",")} \`);

        const modes: Mode[] = [mZ, mA, mM];
        modes.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        log(\`modes:\${modes.join(",")}\`);
      });
    `);
    expect(out).toBe(
      "true:true:false:false false:true:false:true true:true:false:false true:true:false:false true:true:false:false true:true:false:false false:false:true:true false:true:false:true sorted:alpha,cafe,café,zebra,😀,\uE000 modes:alpha,middle,zebra",
    );
  });

  test("works on heap panio_string_t without leaks or copying", async () => {
    const body = `
      function make(n: i32): string {
        return \`item-\${n}-😀\`;
      }

      program.spawn(async () => {
        let s = "hello";
        s += "-hello";
        const built = make(7);
        const m2 = make(2);
        const m9 = make(9);
        const list: string[] = [make(9), make(2), make(5)];
        list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const cp = built.codePointAt(7) ?? 0;
        const cc = built.charCodeAt(7);
        log(
          \`h:\${s.indexOf("hello")}:\${s.lastIndexOf("hello")}:\${built.indexOf("😀")}:\${cp}:\${cc}:\${m2 < m9}:\${list.join(",")}\`,
        );
      });
    `;
    const cSource = await compiledC({ board: "pico", source: wrap(body), heapBytes: 4096 });
    expect(cSource).not.toContain("panio_string_copy");
    const out = await runApp(body, 4096);
    expect(out).toBe("h:0:6:7:128512:55357:true:item-2-😀,item-5-😀,item-9-😀");
  });

  test("works on non-NUL-terminated HTTP panio_http_slice_t without heap and mixed with heap", async () => {
    const { bodies } = await executeHttpJson(`
      export function POST(req: Request) {
        const q = req.query("q")!;
        const body = req.text();
        return Response.json({
          io: q.indexOf("ba"),
          lio: q.lastIndexOf("ba"),
          cc0: q.charCodeAt(0),
          cp0: q.codePointAt(0) ?? 0,
          cpOob: q.codePointAt(99) ?? 0,
          lt: q < "m",
          gt: body > "c",
          pathLt: req.path < "/api/z",
        });
      }
    `);
    expect(bodies).toEqual([
      { io: 1, lio: 3, cc0: 97, cp0: 97, cpOob: 0, lt: true, gt: false, pathLt: true },
      { io: -1, lio: -1, cc0: 122, cp0: 122, cpOob: 0, lt: false, gt: true, pathLt: true },
    ]);

    const mixed = await executeHttpJson(
      `
      export function POST(req: Request) {
        const n: i32 = 2;
        const tag = \`v\${n}\`;
        const full = \`prefix:\${req.path}\`;
        return Response.json({
          uIdx: req.url.indexOf(tag),
          fIdx: full.indexOf(req.path),
          cmp: req.query("q")! < full,
        });
      }
    `,
      2048,
    );
    expect(mixed.source).not.toContain("panio_slice_copy");
    expect(mixed.bodies).toEqual([
      { uIdx: 22, fIdx: 7, cmp: true },
      { uIdx: -1, fIdx: 7, cmp: false },
    ]);
  });

  test("skips constant folding on lone surrogates so folded and runtime agree", async () => {
    const out = await runApp(`
      program.spawn(async () => {
        const folded = "😀".indexOf("\\uD83D");
        const rt = (program.state.text.length > 0 ? "😀" : "a").indexOf("\\uD83D");
        log(\`\${folded === rt}\`);
      });
    `);
    expect(out).toBe("true");
  });

  test.each([
    [
      "unchecked codePointAt result",
      `function f(s: string): void {
        log(\`\${s.codePointAt(0)}\`);
      }
      program.spawn(async () => {
        f("abc");
      });`,
      "UNSUPPORTED",
      "may be `undefined`",
    ],
    [
      "ambiguous operand order in indexOf",
      `function next(): string {
        program.state.calls += 1;
        return "a";
      }
      program.spawn(async () => {
        log(\`\${next().indexOf(next())}\`);
      });`,
      "EVALUATION_ORDER",
      undefined,
    ],
    [
      "ambiguous operand order in codePointAt",
      `function nextStr(): string {
        program.state.calls += 1;
        return "a";
      }
      function nextPos(): i32 {
        program.state.calls += 1;
        return 0;
      }
      program.spawn(async () => {
        log(\`\${nextStr().codePointAt(nextPos()) ?? 0}\`);
      });`,
      "EVALUATION_ORDER",
      undefined,
    ],
    [
      "ambiguous operand order in string comparison",
      `function next(): string {
        program.state.calls += 1;
        return "a";
      }
      program.spawn(async () => {
        log(\`\${next() < next()}\`);
      });`,
      "EVALUATION_ORDER",
      undefined,
    ],
    [
      "runtime-built receiver without heap",
      `program.spawn(async () => {
        const n = program.state.calls;
        log(\`\${\`x-\${n}\`.indexOf("-")}\`);
      });`,
      "DYNAMIC_ALLOC",
      undefined,
    ],
  ])("reports %s", async (_, body, code, snippet) => {
    const { diagnostics } = await compile({ board: "pico", source: wrap(body) });
    expect(
      diagnostics.some(
        (d) => d.code === code && (snippet === undefined || d.message.includes(snippet)),
      ),
    ).toBe(true);
  });

  const avrSource = `import { board } from "@0xp/panio/board";
import type { i32 } from "@0xp/panio/hal";
import { Program, Uart } from "@0xp/panio/std";
const program = new Program(board, {
  state: { idx: 0, ok: false },
  devices: { uart: new Uart(board.uart0, { tx: board.pins.D1, rx: board.pins.D0, baud: 9600 }) },
});
type Cmd = "start" | "stop";
function check(line: string, cmd: Cmd, pos: i32): i32 {
  const a = line.indexOf(cmd, pos);
  const b = line.lastIndexOf("!", pos);
  const c = line.codePointAt(0) ?? 0;
  const cc = line.charCodeAt(1);
  program.state.ok = line < cmd || Number.isNaN(cc);
  return a + b + (c > 0 ? 1 : 0);
}
program.spawn(async () => {
  const res = await program.devices.uart.readLine();
  if (res.ok) {
    program.state.idx = check(res.value, "start", 2);
  }
});`;

  test("emits AVR-safe PROGMEM helpers and includes math.h for charCodeAt", async () => {
    const { diagnostics, output } = await compile({ board: "arduino-nano", source: avrSource });
    expect(diagnostics).toEqual([]);
    expect(output?.header).toContain("#include <math.h>");
    expect(output?.source).toContain("PANIO_READ_U8");
    expect(output?.source).toContain("panio_view_byte");
    expect(output?.source).not.toContain("strstr");
    expect(output?.source).not.toContain("strcmp");
  });

  test.skipIf(!avr)("compiles cleanly with avr-gcc for arduino-nano", async () => {
    await compiledC({ board: "arduino-nano", source: avrSource }, avr);
  });
});
