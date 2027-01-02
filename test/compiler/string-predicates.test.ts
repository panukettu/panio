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
  request(rt, "POST /api/info?q=hello&tag=v2 HTTP/1.1\\r\\nHost: x\\r\\nX-Role: admin!\\r\\nContent-Length: 9\\r\\n\\r\\nbody-test");
  request(rt, "POST /api/info?q=world HTTP/1.1\\r\\nHost: x\\r\\nContent-Length: 4\\r\\n\\r\\nping");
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

describe("string predicates (startsWith, endsWith, includes)", () => {
  test("handles flash strings, literals, symbols, empty strings, and compile-time constants", async () => {
    const out = await runApp(`
      type Mode = "auto" | "manual" | "off";
      const FOLD_S = "hello".startsWith("he");
      const FOLD_E = "hello".endsWith("lo");
      const FOLD_I = "hello".includes("ell");
      const FOLD_P = "hello".endsWith("el", 3);

      function checkBasic(s: string, needle: string): void {
        log(\`\${s.startsWith(needle)}:\${s.endsWith(needle)}:\${s.includes(needle)} \`);
      }

      function checkSym(m: Mode, s: string): void {
        log(\`\${m.startsWith("au")}:\${m.endsWith("al")}:\${m.includes("nu")}:\${s.includes(m)}:\${m.startsWith(s)} \`);
      }

      program.spawn(async () => {
        log(\`fold:\${FOLD_S}:\${FOLD_E}:\${FOLD_I}:\${FOLD_P} \`);
        checkBasic("hello world", "hello");
        checkBasic("hello world", "world");
        checkBasic("hello world", "lo wo");
        checkBasic("hello world", "hello world");
        checkBasic("hello world", "hello world!");
        checkBasic("hello world", "HELLO");
        checkBasic("hello world", "");
        checkBasic("", "");
        checkBasic("", "a");
        const m1: Mode = "auto";
        const m2: Mode = "manual";
        checkSym(m1, "automated");
        checkSym(m2, "man");
      });
    `);
    expect(out).toBe(
      "fold:true:true:true:true true:false:true false:true:true false:false:true true:true:true false:false:false false:false:false true:true:true true:true:true false:false:false true:false:false:true:false false:true:true:false:true ",
    );
  });

  test("matches JS position and endPosition semantics including negatives, clamping, floats, NaN, and optional args", async () => {
    const out = await runApp(`
      function testPos(s: string, optPos?: i32, optEnd?: i32): void {
        const xs: i32[] = [2];
        const oob = program.state.calls + 9;
        const flt: f32 = 1.9;
        const negFlt: f32 = -1.9;
        const nanVal: f32 = NaN;
        const infVal: f32 = Infinity;
        const nInfVal: f32 = -Infinity;
        const bigU: u32 = 100000;
        const flag = program.state.calls > 0;
        log(
          \`s:\${s.startsWith("cd", 2)}:\${s.startsWith("ab", -5)}:\${s.startsWith("ab", 0)}:\${s.startsWith("", 99)}:\${s.startsWith("a", 99)}:\${s.startsWith("bc", flt)}:\${s.startsWith("ab", negFlt)}:\${s.startsWith("ab", nanVal)}:\${s.startsWith("ab", nInfVal)}:\${s.startsWith("a", infVal)}:\${s.startsWith("cd", optPos)}:\${s.startsWith("cd", xs[0])}:\${s.startsWith("ab", xs[oob])}:\${s.startsWith("ab", undefined)}:\${s.startsWith("cd", flag ? 2 : undefined)} \`,
        );
        log(
          \`e:\${s.endsWith("cd", 4)}:\${s.endsWith("ab", 2)}:\${s.endsWith("a", 0)}:\${s.endsWith("", 0)}:\${s.endsWith("", -5)}:\${s.endsWith("a", -5)}:\${s.endsWith("ef", 99)}:\${s.endsWith("ef", bigU)}:\${s.endsWith("ef", infVal)}:\${s.endsWith("a", nanVal)}:\${s.endsWith("", nanVal)}:\${s.endsWith("a", flt)}:\${s.endsWith("ef", optEnd)}:\${s.endsWith("ab", xs[0])}:\${s.endsWith("ef", xs[oob])}:\${s.endsWith("ef", undefined)}:\${s.endsWith("ef", flag ? 2 : undefined)} \`,
        );
        log(
          \`i:\${s.includes("cd", 2)}:\${s.includes("cd", 3)}:\${s.includes("ab", -10)}:\${s.includes("", 99)}:\${s.includes("ef", 99)}:\${s.includes("bc", flt)}:\${s.includes("ab", nanVal)}:\${s.includes("ef", infVal)}:\${s.includes("cd", optPos)}:\${s.includes("ab", xs[oob])}\`,
        );
      }

      program.spawn(async () => {
        testPos("abcdef", 2, undefined);
      });
    `);
    expect(out).toBe(
      "s:true:true:true:true:false:true:true:true:true:false:true:true:true:true:false e:true:true:false:true:true:false:true:true:true:false:true:true:true:true:true:true:true i:true:false:true:true:false:true:true:false:true:true",
    );
  });

  test("maps UTF-16 code unit positions over multibyte UTF-8 including surrogate pairs", async () => {
    const out = await runApp(`
      function checkUtf8(cafe: string, euro: string, emoji: string, mix: string): void {
        log(
          \`cafe:\${cafe.startsWith("fé", 2)}:\${cafe.endsWith("caf", 3)}:\${cafe.endsWith("é", 4)}:\${cafe.includes("é", 3)}:\${cafe.includes("é", 4)} \`,
        );
        log(
          \`euro:\${euro.startsWith("€", 1)}:\${euro.startsWith("b", 2)}:\${euro.endsWith("€", 2)}:\${euro.includes("€", 1)}:\${euro.includes("€", 2)} \`,
        );
        log(
          \`em:\${emoji.startsWith("😀", 1)}:\${emoji.startsWith("😀", 2)}:\${emoji.startsWith("b", 2)}:\${emoji.startsWith("b", 3)}:\${emoji.startsWith("", 2)}:\${emoji.endsWith("a", 1)}:\${emoji.endsWith("a", 2)}:\${emoji.endsWith("😀", 2)}:\${emoji.endsWith("😀", 3)}:\${emoji.endsWith("", 2)}:\${emoji.endsWith("b", 4)}:\${emoji.includes("😀", 1)}:\${emoji.includes("😀", 2)}:\${emoji.includes("b", 2)}:\${emoji.includes("b", 3)}:\${emoji.includes("", 2)} \`,
        );
        log(\`mix:\${mix.includes("café", 2)}:\${mix.includes("café", 3)}:\${mix.endsWith("🚀", 8)}\`);
      }

      program.spawn(async () => {
        checkUtf8("café", "a€b", "a😀b", "🎉café🚀");
      });
    `);
    expect(out).toBe(
      "cafe:true:true:true:true:false euro:true:true:true:true:false em:true:false:false:true:true:true:false:false:true:true:true:true:false:true:true:true mix:true:false:true",
    );
  });

  test("works on heap panio_string_t without leaks or copying", async () => {
    const body = `
      type Tag = "ok" | "err";
      function make(n: i32): string {
        return \`item-\${n}-end\`;
      }

      program.spawn(async () => {
        let s = "hello";
        s += "-world";
        const n: i32 = 42;
        const built = make(n);
        const tag: Tag = "ok";
        const needle = \`-\${n}-\`;
        log(
          \`h:\${s.startsWith("hello")}:\${s.endsWith("world")}:\${s.includes("o-w")}:\${built.startsWith("item-42")}:\${built.includes(needle)}:\${built.endsWith("end")}:\${make(7).startsWith("item-7")}:\${\`pre-\${tag}\`.endsWith(tag)}:\${tag.includes("o")}\`,
        );
      });
    `;
    const cSource = await compiledC({ board: "pico", source: wrap(body), heapBytes: 2048 });
    expect(cSource).not.toContain("panio_string_copy");
    const out = await runApp(body, 2048);
    expect(out).toBe("h:true:true:true:true:true:true:true:true:true");
  });

  test("evaluates single impure operand once and works in program.state expressions", async () => {
    const out = await runApp(`
      function nextStr(): string {
        program.state.calls += 1;
        return program.state.calls === 1 ? "alpha" : "beta";
      }
      function nextPos(): i32 {
        program.state.calls += 1;
        return 2;
      }

      program.spawn(async () => {
        const a = nextStr().startsWith("al");
        const b = "alpha".includes(nextStr());
        const text = program.state.text;
        const c = text.endsWith("el", nextPos() + 1);
        const d = program.state.text.startsWith("he");
        const foldedSurrogate = "😀".includes("\\uD83D");
        const runtimeEmoji = program.state.text.length > 0 ? "😀" : "a";
        const runtimeSurrogate = runtimeEmoji.includes("\\uD83D");
        log(\`\${a}:\${b}:\${c}:\${d}:\${program.state.calls}:\${foldedSurrogate === runtimeSurrogate}\`);
      });
    `);
    expect(out).toBe("true:false:true:true:3:true");
  });

  test("works on non-NUL-terminated HTTP panio_http_slice_t without heap", async () => {
    const { bodies } = await executeHttpJson(`
      export function POST(req: Request) {
        const q = req.query("q");
        const role = req.header("x-role");
        const qStarts = q !== undefined && q.startsWith("he");
        const roleEnds = role !== undefined && role.endsWith("!");
        return Response.json({
          pStart: req.path.startsWith("/api"),
          pEnd: req.path.endsWith("/info"),
          pNoQuery: req.path.includes("?"),
          pNotQueryEnd: req.path.endsWith("?q=hello&tag=v2"),
          uInc: req.url.includes("tag=v2"),
          qStarts,
          qBang: req.query("q")!.endsWith("lo"),
          roleEnds,
          bodyInc: req.text().includes("test"),
          methodStart: req.method.startsWith("PO"),
        });
      }
    `);
    expect(bodies).toEqual([
      {
        pStart: true,
        pEnd: true,
        pNoQuery: false,
        pNotQueryEnd: false,
        uInc: true,
        qStarts: true,
        qBang: true,
        roleEnds: true,
        bodyInc: true,
        methodStart: true,
      },
      {
        pStart: true,
        pEnd: true,
        pNoQuery: false,
        pNotQueryEnd: false,
        uInc: false,
        qStarts: false,
        qBang: false,
        roleEnds: false,
        bodyInc: false,
        methodStart: true,
      },
    ]);
  });

  test("mixes HTTP slices and heap panio_string_t without panio_slice_copy", async () => {
    const { bodies, source } = await executeHttpJson(
      `
      export function POST(req: Request) {
        const n: i32 = 2;
        const tag = \`v\${n}\`;
        const full = \`prefix:\${req.path}:suffix\`;
        return Response.json({
          uHasTag: req.url.includes(tag),
          fullHasPath: full.includes(req.path),
          qStarts: req.query("q")!.startsWith(\`he\`),
          bodyHas: req.text().includes(\`te\`),
        });
      }
    `,
      2048,
    );
    expect(source).not.toContain("panio_slice_copy");
    expect(bodies).toEqual([
      { uHasTag: true, fullHasPath: true, qStarts: true, bodyHas: true },
      { uHasTag: false, fullHasPath: true, qStarts: false, bodyHas: false },
    ]);
  });

  test.each([
    [
      "ambiguous operand order between receiver and search",
      `function next(): string {
        program.state.calls += 1;
        return "a";
      }
      program.spawn(async () => {
        log(\`\${next().startsWith(next())}\`);
      });`,
      "EVALUATION_ORDER",
    ],
    [
      "ambiguous operand order between shared state receiver and impure position",
      `function nextPos(): i32 {
        program.state.calls += 1;
        return 2;
      }
      program.spawn(async () => {
        log(\`\${program.state.text.endsWith("el", nextPos())}\`);
      });`,
      "EVALUATION_ORDER",
    ],
    [
      "runtime-built receiver without heap",
      `program.spawn(async () => {
        const n = program.state.calls;
        log(\`\${\`x-\${n}\`.startsWith("x")}\`);
      });`,
      "DYNAMIC_ALLOC",
    ],
  ])("reports %s", async (_, body, code) => {
    const { diagnostics } = await compile({ board: "pico", source: wrap(body) });
    expect(diagnostics.some((d) => d.code === code)).toBe(true);
  });

  const avrSource = `import { board } from "@0xp/panio/board";
import type { i32 } from "@0xp/panio/hal";
import { Program, Uart } from "@0xp/panio/std";
const program = new Program(board, {
  state: { matched: false },
  devices: { uart: new Uart(board.uart0, { tx: board.pins.D1, rx: board.pins.D0, baud: 9600 }) },
});
type Cmd = "start" | "stop";
function check(line: string, cmd: Cmd, pos: i32): boolean {
  return line.startsWith(cmd) || line.endsWith("!", pos) || line.includes("café");
}
program.spawn(async () => {
  const res = await program.devices.uart.readLine();
  if (res.ok) {
    program.state.matched = check(res.value, "start", 4) || res.value.startsWith("OK");
  }
});`;

  test("emits AVR-safe PROGMEM helpers without raw memcmp/strstr", async () => {
    const { diagnostics, output } = await compile({ board: "arduino-nano", source: avrSource });
    expect(diagnostics).toEqual([]);
    expect(output?.source).toContain("PANIO_READ_U8");
    expect(output?.source).toContain("panio_view_byte");
    expect(output?.source).not.toContain("strstr");
  });

  test.skipIf(!avr)("compiles cleanly with avr-gcc for arduino-nano", async () => {
    await compiledC({ board: "arduino-nano", source: avrSource }, avr);
  });
});
