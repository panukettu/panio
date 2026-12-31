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
import type { f32, i32, u8 } from "@0xp/panio/hal";
import { type Result, err, log, ms, ok, sleep } from "@0xp/panio/std";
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

async function compileHttp(
  routeBody: string,
  extra = "",
  heapBytes?: number,
): Promise<CompileResult> {
  const entry = "src/main.ts";
  const main = `import { board } from "@0xp/panio/board";
import type { f32, i32, u8 } from "@0xp/panio/hal";
import { Program, Wifi } from "@0xp/panio/std";
import { HttpServer } from "@0xp/panio/std/http";
export const program = new Program(board, {
  state: {},
  devices: { wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi) },
});
${extra}
program.spawn(async () => {
  const w = await program.devices.wifi.connect("home", "secret");
  if (!w.ok) return;
  const s = await program.devices.server.start();
  if (!s.ok) return;
});`;
  const route = `import type { f32, i32, u8 } from "@0xp/panio/hal";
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
  request(rt, "GET /api/info?v=a HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n");
  request(rt, "GET /api/info?v=b HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n");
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

async function executeHttpJson(routeBody: string): Promise<readonly unknown[]> {
  const { diagnostics, output } = await compileHttp(routeBody);
  if (output === undefined) {
    throw new Error(JSON.stringify(diagnostics, undefined, 2));
  }
  const dir = await mkdtemp(path.join(tmpdir(), "panio-http-json-"));
  try {
    await Bun.write(path.join(dir, "panio_gen.h"), output.header);
    await Bun.write(path.join(dir, "app.c"), output.source);
    await Bun.write(path.join(dir, "harness.c"), HTTP_HARNESS);
    const binary = path.join(dir, "app");
    await runCommand(httpCompileArgs(dir, binary));
    const raw = await runCommand([binary]);
    return raw
      .split("\n===\n")
      .slice(0, 2)
      .map((response) => JSON.parse(response.split("\r\n\r\n")[1] ?? ""));
  } finally {
    await rm(dir, { recursive: true });
  }
}

function startupApp(body: string): string {
  return `import { board } from "@0xp/panio/board";
import { Program, Wifi, log } from "@0xp/panio/std";
import { HttpServer } from "@0xp/panio/std/http";
const program = new Program(board, {
  state: {},
  devices: { wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi) },
});
const { devices } = program;
async function startup() {
  const wifi = await devices.wifi.connect("ssid", "pass");
  if (!wifi.ok) return { error: wifi.error };
  const server = await devices.server.start();
  if (!server.ok) return { error: server.error };
  return { ip: devices.wifi.ip() };
}
${body}`;
}

describe("inferred-return startup() shape union", () => {
  const caller = `
    program.spawn(async () => {
      if ("error" in (await startup())) {
        log("fail1 ");
      } else {
        log("ok1 ");
      }
      const dup = await startup();
      if ("error" in dup) {
        log(\`err:\${dup.error} \`);
      } else {
        log(\`unexpected:\${dup.ip} \`);
      }
      await devices.server.stop();
      const res = await startup();
      if ("error" in res) {
        log(\`err2:\${res.error}\`);
      } else {
        log(\`ip:\${res.ip}\`);
      }
    });
  `;

  test("executes with memory.heap without leaks or UAF", async () => {
    const out = await execute({
      board: "picow",
      source: startupApp(caller),
      harness: "test/compiler/array-heap.c",
      heapBytes: 2048,
    });
    expect(out).toBe("ok1 err:already_running ip:192.168.4.2");
  });

  test("executes without heap (static strings)", async () => {
    const out = await execute({
      board: "picow",
      source: startupApp(caller),
      harness: "test/compiler/arrays.c",
    });
    expect(out).toBe("ok1 err:already_running ip:192.168.4.2");
  });

  const partialCaller = `
    program.spawn(async () => {
      const s1 = await startup();
      if (s1?.error) log(\`q1:\${s1.error} \`);
      else log("q1:ok ");
      if (s1.error) log(\`d1:\${s1.error} \`);
      else log(\`d1:\${s1.ip ?? "none"} \`);

      const s2 = await startup();
      if (s2?.error) log(\`q2:\${s2.error} \`);
      if (s2.error) log(\`d2:\${s2.error} \`);
      log(\`cmp:\${s1.error !== undefined}:\${s1.error === undefined}:\${s2.error !== undefined}:\${s2.error === undefined} \`);

      if ((await startup())?.error) log("aq:err ");
      if ((await startup()).error) log("ad:err ");

      const { error: e2, ip: ip2 } = await startup();
      log(\`des2:\${e2 ?? "none"}:\${ip2 ?? "none"} \`);

      await devices.server.stop();
      const { error: e3, ip: ip3 } = await startup();
      log(\`des3:\${e3 ?? "none"}:\${ip3 ?? "none"} \`);

      await devices.server.stop();
      if ((await startup())?.error) log("aq3:err");
      else log("aq3:ok");
    });
  `;

  test("supports partial field reads, optional chaining, and destructuring with heap", async () => {
    const out = await execute({
      board: "picow",
      source: startupApp(partialCaller),
      harness: "test/compiler/array-heap.c",
      heapBytes: 2048,
    });
    expect(out).toBe(
      "q1:ok d1:192.168.4.2 q2:already_running d2:already_running cmp:false:true:true:false aq:err ad:err des2:already_running:none des3:none:192.168.4.2 aq3:ok",
    );
  });

  test("supports partial field reads, optional chaining, and destructuring without heap", async () => {
    const out = await execute({
      board: "picow",
      source: startupApp(partialCaller),
      harness: "test/compiler/arrays.c",
    });
    expect(out).toBe(
      "q1:ok d1:192.168.4.2 q2:already_running d2:already_running cmp:false:true:true:false aq:err ad:err des2:already_running:none des3:none:192.168.4.2 aq3:ok",
    );
  });
});

describe("partial union field reads", () => {
  test("lowers nullish coalescing, non-null assertion, optional fields, multi-variant, optional union, and empty symbol truthiness", async () => {
    const out = await runApp(`
      type Pair = { a: i32; b?: never } | { b: i32; a?: never };
      type OptSide = { a: i32; note?: i32 } | { b: i32; note?: never };
      type LitAbsent = { kind: "a"; y: i32 } | { kind: "b"; y?: undefined };
      type Multi =
        | { a: i32; x: i32; b?: never; c?: never }
        | { b: i32; x: i32; a?: never; c?: never }
        | { c: i32; a?: never; b?: never; x?: never };
      type Code = "" | "err";
      type Coded = { code: Code; ok?: never } | { ok: true; code?: never };

      function makePair(flag: boolean): Pair {
        return flag ? { a: 7 } : { b: 9 };
      }

      function getMulti(which: i32): Multi {
        program.state.calls += 1;
        if (which === 0) return { a: 1, x: 10 };
        if (which === 1) return { b: 2, x: 20 };
        return { c: 3 };
      }

      function makeErr(flag: boolean) {
        if (flag) return { error: "bad" as const };
        return { ip: "1.2.3.4" };
      }

      function showOptSide(r: OptSide): void {
        const has = r.note !== undefined;
        let val: i32 = -1;
        if (r.note !== undefined) {
          val = r.note;
        }
        log(\`\${r.note ?? 0}:\${has}:\${val} \`);
      }

      function showLit(u: LitAbsent): i32 {
        return u.y ?? 99;
      }

      function showCoded(r: Coded): void {
        let truthy = false;
        if (r.code) {
          truthy = true;
        }
        log(\`\${truthy}:\${r.code !== undefined} \`);
      }

      program.spawn(async () => {
        const p1 = makePair(true);
        const p2 = makePair(false);
        log(\`p:\${p1.a ?? 99}:\${p2.a ?? 99}:\${p1.a!}:\${p2.a!} \`);

        log("os:");
        showOptSide({ a: 1, note: 42 });
        showOptSide({ a: 2 });
        showOptSide({ b: 3 });
        log(\`lit:\${showLit({ kind: "a", y: 5 })}:\${showLit({ kind: "b" })} \`);

        const m0 = getMulti(0).x ?? -1;
        const m1 = getMulti(1).x ?? -1;
        const m2 = getMulti(2).x ?? -1;
        const mHas = getMulti(1).x !== undefined;
        const mMiss = getMulti(2).x === undefined;
        log(\`m:\${m0}:\${m1}:\${m2}:\${mHas}:\${mMiss}:\${program.state.calls} \`);

        const uNone = program.state.calls > 100 ? makeErr(true) : undefined;
        const uErr = program.state.calls > 0 ? makeErr(true) : undefined;
        const uIp = program.state.calls > 0 ? makeErr(false) : undefined;
        log(
          \`opt:\${uNone?.error ?? "none"}:\${uErr?.error ?? "none"}:\${uIp?.error ?? "none"}:\${uNone?.error ? "T" : "F"}:\${uErr?.error ? "T" : "F"}:\${uIp?.error ? "T" : "F"} \`,
        );

        log("sym:");
        showCoded({ code: "" });
        showCoded({ code: "err" });
        showCoded({ ok: true });
      });
    `);
    expect(out).toBe(
      "p:7:99:7:0 os:42:true:42 0:false:-1 0:false:-1 lit:5:99 m:10:20:-1:true:true:5 opt:none:bad:none:F:T:F sym:false:true true:true false:false ",
    );
  });

  test("handles heap strings and heap arrays in partial union reads and destructuring without leaks", async () => {
    const out = await runApp(
      `
      function makeText(flag: boolean, n: i32) {
        if (flag) return { text: \`hi-\${n}\` };
        return { num: n };
      }

      function makeList(flag: boolean, n: i32) {
        if (flag) return { list: [n, n + 1] };
        return { num: n };
      }

      function makeBoth(flag: boolean, n: i32) {
        if (flag) return { text: \`t-\${n}\` };
        return { list: [n * 10, n * 10 + 1] };
      }

      program.spawn(async () => {
        const t1 = makeText(true, 1);
        const t2 = makeText(false, 2);
        const s1 = t1.text ?? "none";
        const s2 = t2.text ?? "none";
        log(\`t:\${s1}:\${s2} \`);

        const l1 = makeList(true, 7);
        const l2 = makeList(false, 8);
        log(\`l:\${l1.list?.length ?? -1}:\${l1.list?.[0] ?? -1}:\${l2.list?.length ?? -1}:\${l2.list?.[0] ?? -1} \`);

        const { text: bt1, list: bl1 } = makeBoth(true, 3);
        const { text: bt2, list: bl2 } = makeBoth(false, 4);
        log(
          \`d:\${bt1 ?? "none"}:\${bt1 ? "T" : "F"}:\${bl1?.length ?? -1}:\${bt2 ?? "none"}:\${bl2 ? "T" : "F"}:\${bl2?.length ?? -1}:\${bl2?.[1] ?? -1}\`,
        );
      });
    `,
      2048,
    );
    expect(out).toBe("t:hi-1:none l:2:7:-1:-1 d:t-3:T:-1:none:T:2:41");
  });

  test("handles zero-valued symbol truthiness, mixed required/optional variants, and partial field equality", async () => {
    const out = await runApp(`
      type ErrOrIp = { error: "err" | "bad"; ip?: never } | { ip: string; error?: never };
      type MixReqFirst = { kind: "a"; x: i32 } | { kind: "b"; x?: i32 };
      type MixOptFirst = { kind: "b"; x?: i32 } | { kind: "a"; x: i32 };
      type Mix3 = { kind: "a"; x: i32 } | { kind: "b"; x?: i32 } | { kind: "c"; x?: never };
      type OptX = { a: i32; x: i32; b?: never } | { b: i32; x?: never; a?: never };

      function checkSym(r: ErrOrIp): string {
        const e = r.error!;
        return e ? "T" : "F";
      }

      function showReqFirst(r: MixReqFirst): void {
        const { x } = r;
        log(\`\${r.x ?? -1}/\${x ?? -1} \`);
      }

      function showOptFirst(r: MixOptFirst): void {
        const { x } = r;
        log(\`\${r.x ?? -1}/\${x ?? -1} \`);
      }

      function readMix3(r: Mix3): i32 {
        if (r.x !== undefined) return r.x;
        return -1;
      }

      function cmpX(r1: OptX, r2: OptX): void {
        log(\`\${r1.x === r2.x}:\${r1.x !== r2.x} \`);
      }

      program.spawn(async () => {
        const cs: ("err" | "")[] = ["err", ""];
        const c0 = cs[0]!;
        const c1 = cs[1]!;
        const oob = program.state.calls + 9;
        const c9 = cs[oob]!;
        log(
          \`z:\${checkSym({ error: "err" })}:\${checkSym({ ip: "1.2.3.4" })}:\${c0 ? "T" : "F"}:\${c1 ? "T" : "F"}:\${c9 ? "T" : "F"} \`,
        );

        log("rf:");
        showReqFirst({ kind: "a", x: 10 });
        showReqFirst({ kind: "b", x: 20 });
        showReqFirst({ kind: "b" });

        log("of:");
        showOptFirst({ kind: "a", x: 10 });
        showOptFirst({ kind: "b", x: 20 });
        showOptFirst({ kind: "b" });

        log(
          \`m3:\${readMix3({ kind: "a", x: 10 })}:\${readMix3({ kind: "b", x: 20 })}:\${readMix3({ kind: "b" })}:\${readMix3({ kind: "c" })} \`,
        );

        const p10: OptX = { a: 1, x: 10 };
        const p10b: OptX = { a: 2, x: 10 };
        const p20: OptX = { a: 1, x: 20 };
        const ab1: OptX = { b: 1 };
        const ab2: OptX = { b: 2 };
        log("eq:");
        cmpX(p10, p10b);
        cmpX(p10, p20);
        cmpX(p10, ab1);
        cmpX(ab1, p10);
        cmpX(ab1, ab2);
      });
    `);
    expect(out).toBe(
      "z:T:F:T:F:F rf:10/10 20/20 -1/-1 of:10/10 20/20 -1/-1 m3:10:20:-1:-1 eq:true:false false:true false:true false:true true:false ",
    );
  });
});

describe("shape-tagged object unions", () => {
  test("handles 2-way, 3-way, subset, shared, tag/as, escaped keys, narrowing and conversions", async () => {
    const out = await runApp(`
      type Pair = { a: i32 } | { b: string };
      type PairFlip = { b: string } | { a: i32 };
      type Triple = { a: i32; v: i32 } | { b: i32; v: i32 } | { c: i32; v: f32 };
      type Subset = { a: i32 } | { a: i32; b: string };
      type Shared = { shared: i32; a: i32 } | { shared: i32; b: string };
      type Reserved = { tag: i32; a: i32 } | { tag: i32; b: string };
      type ReservedAs = { as: i32; x: i32 } | { as: i32; y: i32 };
      type Escaped = { "a-b": i32; label: string } | { "a_2db": i32; label: string };
      type OtherPair = { b: string } | { c: boolean };

      function checkPair(p: Pair): string {
        const flipped: PairFlip = p;
        const hasA: boolean = "a" in flipped;
        if (hasA && "a" in p) {
          return "A";
        }
        return !("a" in p) && "b" in p ? p.b : "none";
      }

      function showTriple(t: Triple): void {
        if (!("c" in t)) {
          log(\`\${t.v}:\${"a" in t ? t.a : t.b} \`);
        } else {
          log(\`c:\${t.c}:\${t.v} \`);
        }
      }

      function showSubset(s: Subset): void {
        const hasA = "a" in s;
        if ("b" in s) {
          log(\`\${hasA}:\${s.a}:\${s.b} \`);
        } else {
          log(\`\${hasA}:\${s.a} \`);
        }
      }

      function toOther(p: Pair): OtherPair {
        return "b" in p ? p : { c: p.a > 0 };
      }

      const FLASH: readonly Pair[] = [{ a: 7 }, { b: "fl" }];
      const FLASH_RES: readonly Reserved[] = [{ tag: 11, a: 1 }, { tag: 12, b: "z" }];
      type OptUnion = { a: i32; note?: string } | { b: i32 };

      program.spawn(async () => {
        const p1: Pair = { a: 1 };
        const p2: Pair = { b: "hi" };
        log(\`\${checkPair(p1)} \${checkPair(p2)} \`);

        const ts: Triple[] = [{ a: 10, v: 1 }, { b: 20, v: 2 }, { c: 30, v: 1.5 }];
        for (const t of ts) {
          showTriple(t);
        }

        const ss: Subset[] = [{ a: 5 }, { a: 6, b: "sub" }];
        for (const s of ss) {
          showSubset(s);
        }

        const sh: Shared = { shared: 1, b: "keep" };
        const bumped: Shared = { ...sh, shared: 9 };
        if ("b" in bumped) {
          log(\`sh:\${bumped.shared}:\${bumped.b} \`);
        }

        let r1: Reserved = { tag: 42, a: 3 };
        if ("a" in r1) {
          r1.tag = 43;
          const { a } = r1;
          log(\`tag:\${r1.tag}:\${a} \`);
        }
        const r2: Reserved = { tag: 99, b: "ok" };
        log(\`r2:\${r2.tag}:\${"b" in r2 ? r2.b : ""} \`);

        const ra: ReservedAs = { as: 7, x: 8 };
        log(\`as:\${ra.as}:\${"x" in ra ? ra.x : 0} \`);

        const es: Escaped[] = [{ "a-b": 1, label: "dash" }, { "a_2db": 2, label: "under" }];
        for (const e of es) {
          log(\`\${"a-b" in e ? "D" : "U"}:\${e.label} \`);
        }

        const o1 = toOther(p1);
        const o2 = toOther(p2);
        log(\`\${"c" in o1 ? o1.c : false}:\${"b" in o2 ? o2.b : ""} \`);

        for (const item of FLASH) {
          log(\`\${"a" in item ? item.a : -1}:\${"b" in item ? item.b : "-"} \`);
        }
        for (const item of FLASH_RES) {
          log(\`fr:\${item.tag}:\${"a" in item ? item.a : -1} \`);
        }

        const opts: OptUnion[] = [{ a: 1 }, { a: 2, note: "n" }, { b: 3 }];
        for (const item of opts) {
          if ("a" in item) {
            log(\`o:\${item.a}:\${item.note ?? "-"} \`);
          } else {
            log(\`ob:\${item.b}:\${"note" in item} \`);
          }
        }

        const condIn = "a" in (p1.a === 1 ? { a: 1 } : { b: 2 });
        const nested: Pair = { a: 1 };
        if ("a" in nested) {
          const again = "a" in nested || "b" in nested;
          log(\`nest:\${again}:\${"b" in nested}:\${condIn}\`);
        }
      });
    `);
    expect(out).toBe(
      "A hi 1:10 2:20 c:30:1.5 true:5 true:6:sub sh:9:keep tag:43:3 r2:99:ok as:7:8 D:dash U:under true:hi 7:- -1:fl fr:11:1 fr:12:-1 o:1:- o:2:n ob:3:false nest:true:false:true",
    );
  });

  test("manages heap strings and arrays in shape unions with zero leaks", async () => {
    const out = await runApp(
      `
      type Msg = { text: string; tag: i32 } | { nums: i32[]; tag: i32 };
      function make(flag: boolean, n: i32): Msg {
        return flag ? { text: \`hello-\${n}\`, tag: n } : { nums: [n, n + 1], tag: n };
      }
      async function makeAsync(flag: boolean, n: i32) {
        await sleep(ms(1));
        if (flag) return { text: \`async-\${n}\` };
        return { nums: [n, n * 2] };
      }
      program.spawn(async () => {
        const items: Msg[] = [make(true, 1), make(false, 2)];
        for (const item of items) {
          if ("text" in item) {
            log(\`t:\${item.text}:\${item.tag} \`);
          } else {
            log(\`n:\${item.nums.join(",")}:t\${item.tag} \`);
          }
        }
        if ("text" in (await makeAsync(true, 3))) {
          log("a1 ");
        }
        if ("nums" in (await makeAsync(false, 4))) {
          log("a2");
        }
      });
    `,
      2048,
    );
    expect(out).toBe("t:hello-1:1 n:2,3:t2 a1 a2");
  });

  test("encodes shape unions with Response.json without synthetic tag", async () => {
    const bodies = await executeHttpJson(`
      type Reply = { tag: i32; ok: boolean } | { error: string; as: i32 };
      function make(flag: boolean): Reply {
        return flag ? { tag: 1, ok: true } : { error: "bad", as: 2 };
      }
      export function GET(req: Request) {
        return Response.json(make(req.query("v") === "a"));
      }
    `);
    expect(bodies).toEqual([
      { tag: 1, ok: true },
      { error: "bad", as: 2 },
    ]);
  });

  const avrSource = wrap(`
    type U = { a: u8; b?: never } | { b: i32; a?: never };
    type ErrU = { error: "bad" | "timeout"; ok?: never } | { ok: true; error?: never };
    function show(u: U): void {
      const { a } = u;
      if (u.a !== undefined) log(\`\${u.a}\`);
      else log(\`\${a ?? 0}:\${u.b ?? 0}\`);
    }
    function showErr(r: ErrU): void {
      if (r?.error) log(r.error);
    }
    program.spawn(async () => {
      show({ a: 1 });
      show({ b: 2 });
      showErr({ error: "bad" });
      showErr({ ok: true });
    });
  `);

  test("emits typed UINT8_C tags for 16-bit AVR", async () => {
    const { diagnostics, output } = await compile({ board: "arduino-nano", source: avrSource });
    expect(diagnostics).toEqual([]);
    expect(output?.source).toContain("UINT8_C(");
  });

  test.skipIf(!avr)("compiles cleanly with avr-gcc for arduino-nano", async () => {
    await compiledC({ board: "arduino-nano", source: avrSource }, avr);
  });
});

describe("in operator on tagged unions, Result, and plain structs", () => {
  test("checks tagged unions, Result<T, E>, Result<void, E>, plain structs, const keys, and side effects", async () => {
    const out = await runApp(`
      type Tagged =
        | { kind: "a"; x: i32 }
        | { kind: "b"; x: i32 }
        | { kind: "c"; y: string };

      const CFG = { host: "local", port: 80 };
      const KEY_A = "a";
      const KEYS = { err: "error", val: "value" };

      function makeRec(): { a: i32 } {
        program.state.calls += 1;
        return { a: program.state.calls };
      }
      function makeRes(isOk: boolean): Result<i32, "bad"> {
        program.state.calls += 1;
        return isOk ? ok(program.state.calls) : err("bad");
      }
      function makeVoid(isOk: boolean): Result<void, "bad"> {
        return isOk ? ok(undefined) : err("bad");
      }
      function makeTagged(n: i32): Tagged {
        program.state.calls += 1;
        if (n === 0) return { kind: "a", x: 1 };
        return n === 1 ? { kind: "b", x: 2 } : { kind: "c", y: "z" };
      }

      program.spawn(async () => {
        const t1: Tagged = { kind: "a", x: 1 };
        const t2: Tagged = { kind: "b", x: 2 };
        const t3: Tagged = { kind: "c", y: "hi" };
        log(\`t:\${"kind" in t1}:\${"x" in t1}:\${"x" in t2}:\${"x" in t3}:\${"y" in t3}:\${"z" in t3} \`);
        if ("x" in t1) {
          log(\`tx:\${t1.x} \`);
        }

        const rOk: Result<i32, "bad"> = ok(7);
        const rErr: Result<i32, "bad"> = err("bad");
        log(\`r:\${"ok" in rOk}:\${KEYS.val in rOk}:\${KEYS.err in rOk}:\${"other" in rOk} \`);
        log(\`e:\${"ok" in rErr}:\${"value" in rErr}:\${"error" in rErr}:\${"other" in rErr} \`);

        const vOk = makeVoid(true);
        const vErr = makeVoid(false);
        log(\`v:\${"ok" in vOk}:\${"value" in vOk}:\${"error" in vOk}:\${"value" in vErr}:\${"error" in vErr} \`);

        const plain = { a: 1, b: 2 };
        const kTpl = \`b\`;
        log(\`p:\${KEY_A in plain}:\${kTpl in plain}:\${"c" in plain}:\${"host" in CFG}:\${"nope" in CFG}:\${"a" in { a: 1 }} \`);

        const s1 = "a" in makeRec();
        const s2 = "missing" in makeRec();
        const s3 = "ok" in makeRes(true);
        const s4 = "other" in makeRes(false);
        const s5 = "x" in makeTagged(1);
        const s6 = "kind" in makeTagged(2);
        const s7 = "a" in { a: makeRec().a };
        log(\`se:\${s1}:\${s2}:\${s3}:\${s4}:\${s5}:\${s6}:\${s7}:\${program.state.calls}\`);
      });
    `);
    expect(out).toBe(
      "t:true:true:true:false:true:false tx:1 r:true:true:false:false e:true:false:true:false v:true:true:false:false:true p:true:true:false:true:false:true se:true:false:true:false:true:true:true:7",
    );
  });

  test("accepts wider pure const records as args, narrower locals, and flash tables", async () => {
    const out = await runApp(`
      interface Pt {
        x: i32;
        y: i32;
      }
      type Tagged = { kind: "a"; x: i32 } | { kind: "b"; y: i32 };

      const WIDE = { x: 3, y: 4, label: "w" };
      const CFG = { origin: { x: 1, y: 2, note: "o" } };
      const WIDE_TAG = { kind: "a", x: 9, label: "t" } as const;
      const PTS: readonly Pt[] = [WIDE, CFG.origin];
      const TAGS: readonly Tagged[] = [WIDE_TAG, { kind: "b", y: 5 }];

      function sum(p: Pt): i32 {
        return p.x + p.y;
      }
      function makePt(): Pt {
        return WIDE;
      }

      function tagValue(t: Tagged): i32 {
        return t.kind === "a" ? t.x : t.y;
      }

      program.spawn(async () => {
        const local: Pt = WIDE;
        const ret = makePt();
        const tag: Tagged = WIDE_TAG;
        let total = sum(WIDE);
        total += sum(local);
        total += sum(ret);
        total += sum(CFG.origin);
        for (const pt of PTS) {
          total += sum(pt);
        }
        let tagSum = tagValue(tag);
        tagSum += tagValue(TAGS[0]!);
        log(\`\${total}:\${tagSum}:\${"label" in local}:\${"x" in local}\`);
      });
    `);
    expect(out).toBe("34:18:false:true");
  });
});

describe("in operator and shape union compile diagnostics", () => {
  test.each([
    [
      "dynamic key",
      `program.spawn(async () => {
        let k = "a";
        const r = { a: 1 };
        log(\`\${k in r}\`);
      });`,
      "constant string",
    ],
    [
      "optional property on plain record",
      `program.spawn(async () => {
        const r: { a: i32; b?: i32 } = { a: 1 };
        log(\`\${"b" in r}\`);
      });`,
      "optional property `b`",
    ],
    [
      "optional property on union",
      `type U = { a: i32; b?: i32 } | { c: i32 };
      function check(u: U): void { log(\`\${"b" in u}\`); }
      program.spawn(async () => { check({ a: 1 }); });`,
      "optional property `b`",
    ],
    [
      "ambiguous shape union with optional extra field",
      `type Bad = { a: i32 } | { a: i32; b?: string };
      function check(u: Bad): void { log(\`\${u.a}\`); }
      program.spawn(async () => { check({ a: 1 }); });`,
      "fixed-size C layout",
    ],
    [
      "ambiguous shape union with same key different types",
      `type Bad = { a: i32 } | { a: string };
      function check(u: Bad): void { log(\`\${"a" in u}\`); }
      program.spawn(async () => { check({ a: 1 }); });`,
      "fixed-size C layout",
    ],
    [
      "ambiguous shape union with only optional fields",
      `type Bad = { a?: i32 } | { b?: string };
      function check(u: Bad): void { log(\`\${"a" in u}\`); }
      program.spawn(async () => { check({}); });`,
      "fixed-size C layout",
    ],
    [
      "required undefined field still rejected",
      `type Bad = { a: i32; b: undefined };
      function check(u: Bad): void { log(\`\${u.a}\`); }
      program.spawn(async () => { check({ a: 1, b: undefined }); });`,
      "fixed-size C layout",
    ],
    [
      "required never field still rejected",
      `type Bad = { a: i32; b: never };
      function check(u: Bad): void { log(\`\${u.a}\`); }
      program.spawn(async () => {
        const bad: Bad | undefined = undefined;
        if (bad !== undefined) check(bad);
      });`,
      "fixed-size C layout",
    ],
    [
      "empty record of only absent properties still rejected",
      `type Bad = { a?: undefined };
      function check(u: Bad): void { log(\`\${"a" in u}\`); }
      program.spawn(async () => { check({}); });`,
      "fixed-size C layout",
    ],
    [
      "non-struct RHS array without heap",
      `program.spawn(async () => {
        const xs: i32[] = [1, 2];
        log(\`\${"0" in xs}\`);
      });`,
      "plain structs, unions, and `Result`",
    ],
    [
      "unnarrowed differently-typed field on shape union mentions in",
      `type U = { a: i32; v: i32 } | { b: i32; v: f32 };
      function show(u: U): void { log(\`\${u.v}\`); }
      program.spawn(async () => { show({ a: 1, v: 2 }); });`,
      "with `in` first",
    ],
    [
      "updating reserved field via unnarrowed union spread",
      `type U = { as: i32; a: i32 } | { as: i32; b: i32 };
      program.spawn(async () => {
        const u: U = { as: 1, a: 2 } as U;
        const v: U = { ...u, as: 3 };
        log(\`\${v.as}\`);
      });`,
      "only fields of all variants can change",
    ],
    [
      "assigning shared field on unnarrowed shape union",
      `type U = { shared: i32; a: i32 } | { shared: i32; b: i32 };
      program.spawn(async () => {
        let u: U = { shared: 1, a: 2 } as U;
        u.shared = 3;
        log(\`\${u.shared}\`);
      });`,
      "replace the whole union value",
    ],
    [
      "assigning field on unnarrowed literal-tagged union with optional counterpart",
      `type T = { kind: "a"; y: i32 } | { kind: "b"; y?: i32 };
      program.spawn(async () => {
        let t: T = { kind: "a", y: 1 } as T;
        t.y = 2;
        log(\`\${t.y ?? 0}\`);
      });`,
      "replace the whole union value",
    ],
    [
      "unchecked partial union field in template",
      `function make(flag: boolean) {
        if (flag) return { a: 1 as i32 };
        return { b: 2 as i32 };
      }
      program.spawn(async () => {
        const r = make(false);
        log(\`\${r.a}\`);
      });`,
      "may be `undefined`; use `r.a ?? ...` or check it",
    ],
    [
      "partial union field with different types across variants",
      `type U =
        | { a: i32; x: i32; b?: never; c?: never }
        | { b: i32; x: string; a?: never; c?: never }
        | { c: i32; a?: never; b?: never; x?: never };
      function show(r: U): void {
        log(\`\${r.x ?? 0}\`);
      }
      program.spawn(async () => { show({ a: 1, x: 2 }); });`,
      "has different types across variants",
    ],
    [
      "optional-chained partial union field with different types across variants",
      `type U =
        | { a: i32; x: i32; b?: never; c?: never }
        | { b: i32; x: string; a?: never; c?: never }
        | { c: i32; a?: never; b?: never; x?: never };
      function show(r: U): void {
        log(\`\${r?.x ?? 0}\`);
      }
      program.spawn(async () => { show({ a: 1, x: 2 }); });`,
      "has different types across variants",
    ],
    [
      "explicit undefined for absent property in object literal",
      `type R = { a: i32; b?: undefined };
      program.spawn(async () => {
        const r: R = { a: 1, b: undefined };
        log(\`\${r.a}\`);
      });`,
      "not a field of this struct",
    ],
    [
      "explicit undefined variable for absent property in object literal",
      `type R = { a: i32; b?: undefined };
      program.spawn(async () => {
        const u: undefined = undefined;
        const r: R = { a: 1, b: u };
        log(\`\${r.a}\`);
      });`,
      "not a field of this struct",
    ],
    [
      "explicit side-effecting call for absent property in object literal",
      `type R = { a: i32; b?: undefined };
      function bump(): undefined { program.state.calls += 1; return undefined; }
      program.spawn(async () => {
        const r: R = { a: 1, b: bump() };
        log(\`\${r.a}\`);
      });`,
      "not a field of this struct",
    ],
    [
      "explicit absent property in literal-tagged union literal",
      `type T = { kind: "a"; y: i32 } | { kind: "b"; y?: undefined };
      program.spawn(async () => {
        const t: T = { kind: "b", y: undefined };
        log(\`\${t.kind}\`);
      });`,
      "not a field of this struct",
    ],
    [
      "explicit absent property in flash array",
      `type T = { kind: "a"; y: i32 } | { kind: "b"; y?: undefined };
      const ITEMS: readonly T[] = [{ kind: "a", y: 1 }, { kind: "b", y: undefined }];
      program.spawn(async () => {
        for (const item of ITEMS) log(\`\${item.kind}\`);
      });`,
      "not a field of this struct",
    ],
  ])("rejects %s", async (_, body, snippet) => {
    const { diagnostics } = await compile({ board: "pico", source: wrap(body) });
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics.some((d) => d.code === "UNSUPPORTED" && d.message.includes(snippet))).toBe(
      true,
    );
  });

  test.each([
    [
      "non-struct RHS array with heap",
      `program.spawn(async () => {
        const xs: i32[] = [1, 2];
        log(\`\${"0" in xs}\`);
      });`,
      "plain structs",
    ],
  ])("rejects %s", async (_, body, snippet) => {
    const { diagnostics } = await compile({ board: "pico", heapBytes: 1024, source: wrap(body) });
    expect(diagnostics.some((d) => d.code === "UNSUPPORTED" && d.message.includes(snippet))).toBe(
      true,
    );
  });

  test("rejects req.json<ShapeUnion>() with UNSUPPORTED and message", async () => {
    const { diagnostics } = await compileHttp(`
      type Shape = { a: i32 } | { b: string };
      export function POST(req: Request) {
        const body = req.json<Shape>();
        return Response.json({ ok: body.ok });
      }
    `);
    expect(
      diagnostics.some(
        (d) =>
          d.code === "UNSUPPORTED" &&
          d.message.includes("unions of literals or of objects with a tag"),
      ),
    ).toBe(true);
  });
});
