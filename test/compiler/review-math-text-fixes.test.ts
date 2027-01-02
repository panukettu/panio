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
import type { bool, f32, i32, u16, u32, u8 } from "@0xp/panio/hal";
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
  const route = `import type { bool, f32, i32, u32 } from "@0xp/panio/hal";
import { Response, type Request } from "@0xp/panio/std/http";
${routeBody}`;
  return compileProject({
    board: getBoard("picow"),
    projectRoot: path.join(ROOT, "test/compiler/virtual"),
    entry,
    http: { prefix: "/api", routeFiles: ["mix.ts"], assets: [] },
    ...(heapBytes !== undefined && { heapBytes }),
    virtualFiles: { [entry]: main, "src/api/mix.ts": route },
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
  request(rt, "GET /api/mix?on=1 HTTP/1.1\\r\\nHost: x\\r\\nX-N: a\\xA9" "bc\\r\\nX-Trail: a\\xA9\\r\\n\\r\\n");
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
  const dir = await mkdtemp(path.join(tmpdir(), "panio-http-mix-"));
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

describe("math, formatting, folding, mixed String(), and NUL string fixes", () => {
  test("handles mixed-branch String() with heap, without heap, in templates, and in HTTP Response.json", async () => {
    const keptNoHeap = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board, { state: { flag: true as bool, n: 42 as i32 } });
        program.spawn(async () => {
          const s = String(program.state.flag ? program.state.n : "hi");
          log(s);
        });
      `,
    });
    expect(keptNoHeap.diagnostics.map((d) => d.code)).toEqual(["DYNAMIC_ALLOC"]);

    const keptHeapOut = await runApp(
      `
      const program = new Program(board, { state: { flag: true as bool, n: 42 as i32, hits: 0 as i32 } });
      function bump(): i32 {
        program.state.hits += 1;
        return program.state.hits;
      }
      program.spawn(async () => {
        const s = program.state;
        const a = String(s.flag ? s.n : "hi");
        const b = String(!s.flag ? s.n : "hi");
        const c = String(s.flag ? s.n + 1 : true);
        const d = String(!s.flag ? s.n : false);
        const e = String((bump(), s.flag ? "a" + s.n : "b" + s.n));
        log(\`\${a}|\${b}|\${c}|\${d}|\${e}|\${s.hits}\`);
      });
    `,
      4096,
    );
    expect(keptHeapOut).toBe("42|hi|43|false|a42|1");

    const tplNoHeapSource = `
      const program = new Program(board, { state: { flag: true as bool, n: 7 as i32 } });
      program.spawn(async () => {
        const s = program.state;
        log(\`r=\${String(s.flag ? "a" + s.n : "b" + s.n)}|\${String(!s.flag ? "a" + s.n : "b" + s.n)}|\${String(s.flag ? s.n : "hi")}\`);
      });
    `;
    const tplNoHeapCheck = await compile({ board: "pico", source: `${PRELUDE}${tplNoHeapSource}` });
    expect(tplNoHeapCheck.diagnostics).toEqual([]);
    expect(tplNoHeapCheck.output?.source).not.toContain("panio_text_build");
    expect(await runApp(tplNoHeapSource)).toBe("r=a7|b7|7");

    const httpNoHeap = await executeHttp(`
      export function GET(req: Request): Response {
        const flag: bool = req.query("on") === "1";
        const count: i32 = req.path.length;
        return Response.json({
          p: req.path,
          s1: String(flag ? count : "hi"),
          s2: String(!flag ? count : "hi"),
          s3: String(flag ? count : true),
          s4: String(!flag ? count : req.path),
        });
      }
    `);
    expect(JSON.parse(httpNoHeap.body)).toEqual({
      p: "/api/mix",
      s1: "8",
      s2: "hi",
      s3: "8",
      s4: "/api/mix",
    });
    expect(httpNoHeap.source).not.toContain("panio_text_build");

    const httpHeap = await executeHttp(
      `
      export function GET(req: Request): Response {
        const flag: bool = req.query("on") === "1";
        const count: i32 = req.path.length;
        const kept1 = String(flag ? count : "hi");
        const kept2 = String(!flag ? count : req.path);
        return Response.json({
          p: req.path,
          s1: kept1,
          s2: kept2,
          s3: String(flag ? count : "hi"),
        });
      }
    `,
      4096,
    );
    expect(JSON.parse(httpHeap.body)).toEqual({
      p: "/api/mix",
      s1: "8",
      s2: "/api/mix",
      s3: "8",
    });
  });

  test("uses modular ToUint32/ToInt32 in Math.clz32 and Math.imul for f32 edge cases", async () => {
    const inputs = [
      2_147_483_648,
      -2_147_483_648,
      -1,
      -1.5,
      -0.5,
      -4_294_967_040,
      4_294_967_040,
      4_294_967_296,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
      0,
      -0,
      1e20,
    ];
    const out = await runApp(`
      const program = new Program(board, {
        state: {
          p31: 2147483648 as f32,
          n31: -2147483648 as f32,
          n1: -1 as f32,
          n15: -1.5 as f32,
          n05: -0.5 as f32,
          nMax: -4294967040 as f32,
          pMax: 4294967040 as f32,
          p32: 4294967296 as f32,
          pinf: Number.POSITIVE_INFINITY,
          ninf: Number.NEGATIVE_INFINITY,
          nan: Number.NaN,
          pz: 0 as f32,
          nz: -0 as f32,
          huge: 1e20 as f32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const vals: f32[] = [
          s.p31, s.n31, s.n1, s.n15, s.n05, s.nMax, s.pMax,
          s.p32, s.pinf, s.ninf, s.nan, s.pz, s.nz, s.huge,
        ];
        for (const v of vals) {
          log(\`\${Math.imul(v, 1)},\${Math.clz32(v)}|\`);
        }
      });
    `);
    const expected = inputs
      .map((x) => {
        const f = Math.fround(x);
        return `${Math.imul(f, 1)},${Math.clz32(f)}|`;
      })
      .join("");
    expect(out).toBe(expected);
  });

  test("preserves IEEE 754 signed zero in Math.abs, Math.min, and Math.max on f32", async () => {
    const out = await runApp(`
      const program = new Program(board, {
        state: { pz: 0.0 as f32, nz: -0.0 as f32, nan: Number.NaN, one: 1.0 as f32, neg: -1.0 as f32 },
      });
      program.spawn(async () => {
        const s = program.state;
        log(
          \`abs:\${Object.is(Math.abs(s.nz), 0)}:\${Object.is(Math.abs(s.nz), -0)}:\${Number.isNaN(Math.abs(s.nan))} \`,
        );
        log(
          \`min:\${Object.is(Math.min(s.pz, s.nz), -0)}:\${Object.is(Math.min(s.nz, s.pz), -0)}:\${Object.is(Math.min(s.pz, s.pz), 0)}:\${Object.is(Math.min(s.nz, s.nz), -0)}:\${Object.is(Math.min(s.nz, s.one), -0)}:\${Number.isNaN(Math.min(s.nan, s.pz))} \`,
        );
        log(
          \`max:\${Object.is(Math.max(s.nz, s.pz), 0)}:\${Object.is(Math.max(s.pz, s.nz), 0)}:\${Object.is(Math.max(s.nz, s.nz), -0)}:\${Object.is(Math.max(s.pz, s.pz), 0)}:\${Object.is(Math.max(s.neg, s.nz), -0)}:\${Number.isNaN(Math.max(s.pz, s.nan))}\`,
        );
      });
    `);
    expect(out).toBe(
      "abs:true:false:true min:true:true:true:true:true:true max:true:true:true:true:true:true",
    );
  });

  test("fixes integer toFixed, large finite f32 formatting, f32 rounding, -0 formatting, and f32 constant folding parity", async () => {
    const out = await runApp(`
      const P = Math.pow(3, 16);
      const C_095 = (0.95).toFixed(1);
      const C_N045 = (-0.45).toFixed(1);
      const C_0145 = (0.145).toFixed(2);
      const C_035 = (0.35).toFixed(1);
      const C_4865 = (48.65).toFixed(1);
      const C_145 = (1.45).toFixed(1);
      const C_2205 = (22.05).toFixed(1);
      const C_UMAX0 = (4294967295 as u32).toFixed(0);
      const C_UMAX1 = (4294967295 as u32).toFixed(1);
      const C_INT2 = (123456789).toFixed(2);

      const program = new Program(board, {
        state: {
          umax: 4294967295 as u32,
          bigI: 123456789 as i32,
          minI: -2147483648 as i32,
          step: 1 as i32,
          f095: 0.95 as f32,
          fn045: -0.45 as f32,
          f0145: 0.145 as f32,
          f035: 0.35 as f32,
          f4865: 48.65 as f32,
          f145: 1.45 as f32,
          f2205: 22.05 as f32,
          fTinyNeg: -0.0001 as f32,
          fNegZero: -0.0 as f32,
          f2p32: 4294967296 as f32,
          f1e10: 1e10 as f32,
          f2p60: 1152921504606846976 as f32,
          fSafe: 9007199254740992 as f32,
          f1e20: 1e20 as f32,
          f1e38: 1e38 as f32,
          fInf: Number.POSITIVE_INFINITY,
          fNinf: Number.NEGATIVE_INFINITY,
          fP: P as f32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const i64Val = Number.MAX_SAFE_INTEGER - s.step;
        log(
          \`int:\${s.umax.toFixed(0)}:\${s.umax.toFixed(1)}:\${s.bigI.toFixed(2)}:\${s.minI.toFixed(1)}:\${i64Val.toFixed(2)}:\${C_UMAX0}:\${C_UMAX1}:\${C_INT2} \`,
        );
        log(
          \`rnd:\${s.f095.toFixed(1)}:\${s.fn045.toFixed(1)}:\${s.f0145.toFixed(2)}:\${s.f035.toFixed(1)}:\${s.f4865.toFixed(1)}:\${s.f145.toFixed(1)}:\${s.f2205.toFixed(1)} \`,
        );
        log(\`fold:\${C_095}:\${C_N045}:\${C_0145}:\${C_035}:\${C_4865}:\${C_145}:\${C_2205} \`);
        log(
          \`zero:\${s.fTinyNeg.toString()}:\${s.fTinyNeg.toFixed(1)}:\${s.fTinyNeg.toFixed(0)}:\${s.fNegZero.toString()}:\${s.fNegZero.toFixed(1)} \`,
        );
        log(
          \`big:\${s.f2p32.toFixed(0)}:\${s.f1e10.toFixed(0)}:\${s.f2p60.toFixed(0)}:\${s.fSafe.toFixed(0)}:\${s.f1e20.toFixed(1)}:\${s.f1e38.toFixed(0)}:\${s.fInf.toFixed(0)}:\${s.fNinf.toFixed(0)} \`,
        );
        log(
          \`p:\${String(P)}:\${P.toString()}:\${P.toFixed(0)}:\${s.fP.toString()}:\${P}\`,
        );
      });
    `);
    const rnd = [
      Math.fround(0.95).toFixed(1),
      Math.fround(-0.45).toFixed(1),
      Math.fround(0.145).toFixed(2),
      Math.fround(0.35).toFixed(1),
      Math.fround(48.65).toFixed(1),
      Math.fround(1.45).toFixed(1),
      Math.fround(22.05).toFixed(1),
    ].join(":");
    expect(out).toBe(
      [
        "int:4294967295:4294967295.0:123456789.00:-2147483648.0:9007199254740990.00:4294967295:4294967295.0:123456789.00",
        `rnd:${rnd}`,
        `fold:${rnd}`,
        "zero:0:-0.0:-0:0:0.0",
        `big:4294967296:10000000000:1152921504606846976:9007199254740992:${Math.fround(1e20).toFixed(1)}:99999996802856924650656260769173209088:Infinity:-Infinity`,
        "p:43046720:43046720:43046720:43046720:43046720",
      ].join(" "),
    );
  });

  test("preserves as f32 during constant folding for toString(radix) and Number predicates", async () => {
    const badRadix = await compile({
      board: "pico",
      source: `${PRELUDE}
        const program = new Program(board);
        program.spawn(async () => {
          log((10 as f32).toString(16));
        });
      `,
    });
    expect(badRadix.diagnostics.some((d) => d.code === "UNSUPPORTED")).toBe(true);

    const out = await runApp(`
      const SAFE_F32 = Number.isSafeInteger(Number.MAX_SAFE_INTEGER as f32);
      const SAFE_INT = Number.isSafeInteger(Number.MAX_SAFE_INTEGER);
      const SAME_F32 = Object.is(Number.MAX_SAFE_INTEGER as f32, Number.MAX_SAFE_INTEGER);
      const FIN_OVER = isFinite(1e40 as f32);
      const STR_F32 = String(Number.MAX_SAFE_INTEGER as f32);
      const program = new Program(board);
      program.spawn(async () => {
        log(\`\${SAFE_F32}:\${SAFE_INT}:\${SAME_F32}:\${FIN_OVER}:\${STR_F32}\`);
      });
    `);
    expect(out).toBe("false:true:false:false:9007199254740992");
  });

  test("preserves embedded NUL bytes across fromCharCode, fromCodePoint, string ops, concat, and HTTP JSON", async () => {
    const out = await runApp(
      `
      const FOLDED = String.fromCharCode(65, 0, 66);
      const FOLDED_LEAD = String.fromCharCode(0, 65);
      const program = new Program(board, {
        state: { z: 0 as i32, n: 9 as i32, nanVal: Number.NaN, infVal: Number.POSITIVE_INFINITY },
      });
      program.spawn(async () => {
        const s = String.fromCharCode(65, program.state.z, 66);
        const sDiff = String.fromCharCode(65, program.state.z, 67);
        const lead = String.fromCharCode(program.state.z, 65);
        let acc = String.fromCharCode(65, program.state.z);
        acc += "B";
        const cp = String.fromCodePoint(65, program.state.z, 0x1f600, program.state.z, 66);
        const withNum = FOLDED + program.state.n;
        const fromNan = String.fromCharCode(program.state.nanVal);
        const fromInf = String.fromCharCode(program.state.infVal);
        log(
          \`rt:\${s.length}:\${s.indexOf("B")}:\${s.lastIndexOf("B")}:\${s.charCodeAt(1)}:\${s.codePointAt(1) ?? 99}:\${s.includes("B")}:\${s.endsWith("B")}:\${s.startsWith("A")} \`,
        );
        log(
          \`eq:\${s === FOLDED}:\${Object.is(s, FOLDED)}:\${s === sDiff}:\${s < sDiff}:\${lead === FOLDED_LEAD}:\${lead.length}:\${acc === s}:\${acc.length} \`,
        );
        log(
          \`cp:\${cp.length}:\${cp.indexOf("B")}:\${cp.charCodeAt(1)}:\${cp.charCodeAt(4)}:\${cp.codePointAt(2) ?? 0}:\${withNum.length}:\${withNum.indexOf("9")} \`,
        );
        log(
          \`nan:\${fromNan.length}:\${fromNan.charCodeAt(0)}:\${fromInf.length}:\${Boolean(fromNan)}\`,
        );
      });
    `,
      4096,
    );
    expect(out).toBe(
      "rt:3:2:2:0:0:true:true:true eq:true:true:false:true:true:2:true:3 cp:6:5:0:0:128512:4:3 nan:1:0:1:true",
    );

    const http = await executeHttp(
      `
      export function GET(req: Request): Response {
        const z: i32 = req.path.length - 8;
        const kept = String.fromCharCode(65, z, 66);
        const h = req.header("x-n") ?? "";
        const hKept = h + "!";
        const trail = (req.header("x-trail") ?? "") + "!";
        const sameF32 = Object.is(0.1 as f32, 0.1);
        const diffI32F32 = Object.is(16777217, 16777216 as f32);
        return Response.json({
          inline: String.fromCharCode(65, z, 66),
          kept,
          h,
          hKept,
          ends: h.endsWith("c"),
          trail,
          sameF32,
          diffI32F32,
        });
      }
    `,
      4096,
    );
    expect(http.body).toContain('"h":"a\uFFFDbc"');
    expect(http.body).toContain('"hKept":"a\uFFFDbc!"');
    expect(http.body).toContain('"ends":true');
    expect(http.body).toContain('"trail":"a\uFFFD!"');
    expect(http.body).toContain('"sameF32":true');
    expect(http.body).toContain('"diffI32F32":false');
    expect(JSON.parse(http.body).inline).toBe("A\0B");
    expect(JSON.parse(http.body).kept).toBe("A\0B");
  });

  test.skipIf(avr === undefined)(
    "compiles all new math, toFixed, and NUL helpers cleanly with avr-gcc",
    async () => {
      const source = `${PRELUDE}
      const program = new Program(board, {
        state: {
          x: 2147483648 as f32,
          pz: 0.0 as f32,
          nz: -0.0 as f32,
          u: 4294967295 as u32,
          step: 1 as i32,
        },
      });
      program.spawn(async () => {
        const s = program.state;
        const i64Val = Number.MAX_SAFE_INTEGER - s.step;
        const c1 = Math.clz32(s.x);
        const c2 = Math.imul(s.x, 1);
        const a = Math.abs(s.nz);
        const mn = Math.min(s.pz, s.nz);
        const mx = Math.max(s.nz, s.pz);
        log(\`\${c1}:\${c2}:\${a}:\${mn}:\${mx}:\${s.u.toFixed(1)}:\${i64Val.toFixed(2)}:\${s.x.toFixed(1)}\`);
      });
    `;
      const c = await compiledC({ board: "arduino-nano", source }, avr);
      expect(c).toContain("panio_to_u32_f32");
      expect(c).toContain("panio_text_u32_fixed");
      expect(c).toContain("panio_text_i64_fixed");
      expect(c).toContain("panio_text_u128_pow2");

      const heapSource = `${PRELUDE}
      const program = new Program(board, { state: { z: 0 as u8 } });
      program.spawn(async () => {
        let s = String.fromCharCode(65, program.state.z);
        s += "B";
        log(\`\${s.length}:\${s.indexOf("B")}:\${s === String.fromCharCode(65, 0, 66)}\`);
      });
    `;
      const heapC = await compiledC(
        { board: "arduino-nano", source: heapSource, heapBytes: 256 },
        avr,
      );
      expect(heapC).toContain("panio_string_of_n");
      expect(heapC).toContain("panio_string_bytes");
    },
  );
});
