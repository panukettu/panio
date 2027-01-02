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
import type { bool, f32, i32, i8, u32, u8 } from "@0xp/panio/hal";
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
  const route = `import type { f32, i32 } from "@0xp/panio/hal";
import { Response, type Request } from "@0xp/panio/std/http";
${routeBody}`;
  return compileProject({
    board: getBoard("picow"),
    projectRoot: path.join(ROOT, "test/compiler/virtual"),
    entry,
    http: { prefix: "/api", routeFiles: ["fmt.ts"], assets: [] },
    ...(heapBytes !== undefined && { heapBytes }),
    virtualFiles: { [entry]: main, "src/api/fmt.ts": route },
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
  request(rt, "GET /api/fmt?tag=alpha HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n");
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
  const dir = await mkdtemp(path.join(tmpdir(), "panio-http-fmt-"));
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

describe("Number.prototype.toString(radix?), standalone toFixed, bool/string toString", () => {
  test("formats u8, i8, i32, u32, i33, i64, and f32 across bases 2, 8, 10, 16, 36", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          b: 255 as u8,
          sb: -42 as i8,
          z: 0 as i32,
          imin: -2147483648 as i32,
          umax: 4294967295 as u32,
          usmall: 3 as u32,
          step: 1 as i32,
          fl: 3.14159 as f32,
          fnan: Number.NaN,
          finf: Number.POSITIVE_INFINITY,
          fninf: Number.NEGATIVE_INFINITY,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const i33Pos = s.umax - 10;
        const i33Neg = s.usmall - 10;
        const bigPos = Number.MAX_SAFE_INTEGER - s.step;
        const bigNeg = Number.MIN_SAFE_INTEGER + s.step;
        const bigZero = Number.MAX_SAFE_INTEGER - Number.MAX_SAFE_INTEGER + s.z;
        log(
          \`u8:\${s.b.toString()}:\${s.b.toString(undefined)}:\${s.b.toString(2)}:\${s.b.toString(8)}:\${s.b.toString(16)}:\${s.b.toString(36)} \`,
        );
        log(
          \`i8:\${s.sb.toString()}:\${s.sb.toString(2)}:\${s.sb.toString(8)}:\${s.sb.toString(16)}:\${s.sb.toString(36)} \`,
        );
        log(
          \`i32:\${s.z.toString(2)}:\${s.z.toString(16)}:\${s.imin.toString()}:\${s.imin.toString(2)}:\${s.imin.toString(16)}:\${s.imin.toString(36)} \`,
        );
        log(
          \`u32:\${s.umax.toString()}:\${s.umax.toString(2)}:\${s.umax.toString(8)}:\${s.umax.toString(16)}:\${s.umax.toString(36)} \`,
        );
        log(
          \`i33:\${i33Pos.toString(16)}:\${i33Neg.toString(2)}:\${i33Neg.toString(16)} \`,
        );
        log(
          \`i64:\${bigPos.toString(2)}:\${bigPos.toString(16)}:\${bigPos.toString(36)}:\${bigNeg.toString(16)}:\${bigNeg.toString(36)}:\${bigZero.toString(16)} \`,
        );
        log(
          \`f32:\${s.fl.toString()}:\${s.fl.toString(10)}:\${s.fl.toString(undefined)}:\${s.fnan.toString()}:\${s.finf.toString()}:\${s.fninf.toString()}\`,
        );
      });
    `);
    const bigPos = Number.MAX_SAFE_INTEGER - 1;
    const bigNeg = Number.MIN_SAFE_INTEGER + 1;
    expect(out).toBe(
      [
        `u8:255:255:${(255).toString(2)}:${(255).toString(8)}:${(255).toString(16)}:${(255).toString(36)}`,
        `i8:-42:${(-42).toString(2)}:${(-42).toString(8)}:${(-42).toString(16)}:${(-42).toString(36)}`,
        `i32:0:0:-2147483648:${(-2147483648).toString(2)}:${(-2147483648).toString(16)}:${(-2147483648).toString(36)}`,
        `u32:4294967295:${(4294967295).toString(2)}:${(4294967295).toString(8)}:${(4294967295).toString(16)}:${(4294967295).toString(36)}`,
        `i33:${(4294967285).toString(16)}:${(-7).toString(2)}:${(-7).toString(16)}`,
        `i64:${bigPos.toString(2)}:${bigPos.toString(16)}:${bigPos.toString(36)}:${bigNeg.toString(16)}:${bigNeg.toString(36)}:0`,
        "f32:3.142:3.142:3.142:NaN:Infinity:-Infinity",
      ].join(" "),
    );
  });

  test("handles standalone toFixed and toString in log without heap and kept with memory.heap without leaks", async () => {
    const noHeapOut = await runApp(`
      const program = new Program(board, {
        state: { n: 255 as u32, neg: -19 as i32, x: 3.14159 as f32 },
      });
      program.spawn(async () => {
        const s = program.state;
        log(s.x.toFixed());
        log("|");
        log(s.x.toFixed(undefined));
        log("|");
        log(s.x.toFixed(0));
        log("|");
        log(s.x.toFixed(2));
        log("|");
        log(s.x.toFixed(6));
        log("|");
        log(s.n.toString(16));
        log("|");
        log(s.neg.toString(2));
      });
    `);
    expect(noHeapOut).toBe("3|3|3|3.14|3.141590|ff|-10011");

    const heapOut = await runApp(
      `
      const program = new Program(board, {
        state: { n: 48879 as u32, x: 2.71828 as f32, saved: "" },
      });
      function formatHex(v: u32): string {
        return v.toString(16);
      }
      function formatFixed(v: f32): string {
        return v.toFixed(3);
      }
      program.spawn(async () => {
        const s = program.state;
        const hex = formatHex(s.n);
        const fixed = formatFixed(s.x);
        const rounded = s.x.toFixed();
        let cur = s.n.toString(36);
        cur += ":" + s.x.toFixed(1);
        program.state.saved = s.n.toString(16);
        const eq = hex === "beef" && fixed === "2.718" && hex.startsWith("be");
        log(\`\${hex}|\${fixed}|\${rounded}|\${cur}|\${program.state.saved}|\${eq}\`);
        program.state.saved = "";
      });
    `,
      2048,
    );
    expect(heapOut).toBe(`beef|2.718|3|${(48879).toString(36)}:2.7|beef|true`);
  });

  test("handles bool.toString() and str.toString() without heap on flash, symbol, heap, and HTTP slices", async () => {
    const noHeapOut = await runApp(`
      type Mode = "auto" | "manual";
      const program = new Program(board, {
        state: { on: true as bool, off: false as bool, label: "flash", mode: "auto" as Mode },
      });
      program.spawn(async () => {
        const s = program.state;
        const t = s.on.toString();
        const f = s.off.toString();
        const l = s.label.toString();
        const m = s.mode.toString();
        const cond = (!s.on).toString();
        log(\`\${t}:\${f}:\${l}:\${m}:\${cond}:\${t.startsWith("tr")}:\${l.length}:\${m.length}\`);
      });
    `);
    expect(noHeapOut).toBe("true:false:flash:auto:false:true:5:4");

    const heapOut = await runApp(
      `
      const program = new Program(board, { state: { n: 7 as i32, flag: true as bool } });
      program.spawn(async () => {
        const built = \`item-\${program.state.n}\`;
        const same = built.toString();
        const b = program.state.flag.toString();
        log(\`\${same}:\${b}:\${same === "item-7"}\`);
      });
    `,
      1024,
    );
    expect(heapOut).toBe("item-7:true:true");

    const http = await executeHttp(`
      export function GET(req: Request): Response {
        const tag = req.query("tag") ?? "none";
        const n: i32 = tag.length * 16 + 10;
        const f: f32 = 1.25;
        return Response.json({
          tag: tag.toString(),
          hex: n.toString(16),
          fixed: f.toFixed(2),
          ok: (n > 0).toString(),
        });
      }
    `);
    expect(JSON.parse(http.body)).toEqual({
      tag: "alpha",
      hex: (5 * 16 + 10).toString(16),
      fixed: "1.25",
      ok: "true",
    });
    expect(http.source).not.toContain("panio_text_build");
  });

  test("folds constant toString and toFixed at module level into flash without heap", async () => {
    const source = `
      const HEX = (255).toString(16);
      const BIN_NEG = (-42).toString(2);
      const BASE36 = (123456).toString(36);
      const DEC = (99).toString();
      const BIG_HEX = Number.MAX_SAFE_INTEGER.toString(16);
      const BOOL_T = (true).toString();
      const BOOL_F = (false).toString();
      const STR = ("hi").toString();
      const FIXED = (3.14159).toFixed(2);
      const FIXED_ZERO = (3.7).toFixed();
      const FIXED_PI = Math.PI.toFixed(4);

      const program = new Program(board, {
        state: { hex: HEX, fixed: FIXED, flag: BOOL_T, text: STR },
      });

      program.spawn(async () => {
        log(\`\${program.state.hex}|\${BIN_NEG}|\${BASE36}|\${DEC}|\${BIG_HEX}|\${program.state.flag}|\${BOOL_F}|\${program.state.text}|\${program.state.fixed}|\${FIXED_ZERO}|\${FIXED_PI}\`);
      });
    `;

    const { diagnostics, output } = await compile({ board: "pico", source: `${PRELUDE}${source}` });
    expect(diagnostics).toEqual([]);
    const c = output?.source ?? "";
    expect(c).toContain('"ff"');
    expect(c).toContain('"3.14"');
    expect(c).not.toContain("panio_text_build");
    expect(c).not.toContain("panio_text_radix_");

    const out = await runApp(source);
    expect(out).toBe(
      `ff|-101010|${(123456).toString(36)}|99|${Number.MAX_SAFE_INTEGER.toString(16)}|true|false|hi|3.14|4|3.1416`,
    );
  });

  test("reports diagnostics for invalid radix, non-10 radix on f32, invalid toFixed digits, and kept strings without heap", async () => {
    const cases: readonly { readonly body: string; readonly code: string }[] = [
      {
        code: "NUMBER_RANGE",
        body: `const program = new Program(board, { state: { n: 10 as i32 } });
          program.spawn(async () => { log(program.state.n.toString(1)); });`,
      },
      {
        code: "NUMBER_RANGE",
        body: `const program = new Program(board, { state: { n: 10 as i32 } });
          program.spawn(async () => { log(program.state.n.toString(37)); });`,
      },
      {
        code: "NUMBER_RANGE",
        body: `const program = new Program(board, { state: { n: 10 as i32 } });
          program.spawn(async () => { log(program.state.n.toString(1.5)); });`,
      },
      {
        code: "UNSUPPORTED",
        body: `const program = new Program(board, { state: { n: 10 as i32, base: 16 as u8 } });
          program.spawn(async () => { log(program.state.n.toString(program.state.base)); });`,
      },
      {
        code: "UNSUPPORTED",
        body: `const program = new Program(board, { state: { x: 3.5 as f32 } });
          program.spawn(async () => { log(program.state.x.toString(16)); });`,
      },
      {
        code: "UNSUPPORTED",
        body: `const F: f32 = 16;
          const program = new Program(board, { state: {} });
          program.spawn(async () => { log(F.toString(16)); });`,
      },
      {
        code: "UNSUPPORTED",
        body: `const program = new Program(board, { state: { x: 3.5 as f32 } });
          program.spawn(async () => { log(program.state.x.toFixed(7)); });`,
      },
      {
        code: "DYNAMIC_ALLOC",
        body: `const program = new Program(board, { state: { n: 10 as i32 } });
          program.spawn(async () => { const s = program.state.n.toString(16); log(s); });`,
      },
      {
        code: "DYNAMIC_ALLOC",
        body: `const program = new Program(board, { state: { x: 3.5 as f32 } });
          program.spawn(async () => { const s = program.state.x.toFixed(2); log(s); });`,
      },
    ];

    for (const { body, code } of cases) {
      const { diagnostics } = await compile({ board: "pico", source: `${PRELUDE}${body}` });
      expect(diagnostics.some((d) => d.code === code)).toBe(true);
    }
  });

  test.skipIf(avr === undefined)("compiles cleanly with avr-gcc for arduino-nano", async () => {
    const source = `${PRELUDE}
      const HEX = (255).toString(16);
      const program = new Program(board, {
        state: { b: 42 as u8, n: -12345 as i32, u: 4000000000 as u32, x: 1.5 as f32, ok: true as bool },
      });
      program.spawn(async () => {
        const s = program.state;
        const wide = Number.MAX_SAFE_INTEGER - s.b;
        const flag = s.ok.toString();
        const label = HEX.toString();
        log(\`\${label}:\${flag}:\${s.b.toString(2)}:\${s.n.toString(16)}:\${s.u.toString(36)}:\${wide.toString(2)}:\${s.x.toFixed(2)}\`);
      });
    `;
    const c = await compiledC({ board: "arduino-nano", source }, avr);
    expect(c).toContain("panio_text_radix_i64");
    expect(c).toContain("panio_text_radix_u32");
    expect(c).toContain("panio_text_radix_i32");
  });
});
