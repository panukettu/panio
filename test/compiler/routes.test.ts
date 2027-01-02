import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import path from "node:path";

import { type BoardId, getBoard } from "#boards";
import { type CompileResult, type ProjectOptions, compileProject } from "#compiler";

const SERVER = "server: new HttpServer(board.wifi)";
const HTTP = `import { Response, type Request, type RouteContext, type WsSocket } from "@0xp/panio/std/http";`;
const WRITERS = `import type { ChunkWriter, SseEvent } from "@0xp/panio/std/http";`;
const GET = `${HTTP} export function GET() { return new Response("ok"); }`;
const QUEUE = "export const queue = new Channel<number, 2>(2);";
const SINGLE = "web: new HttpServer(board.wifi, { maxConnections: 1 })";

type HttpAsset = NonNullable<ProjectOptions["http"]>["assets"][number];

interface App {
  readonly board?: BoardId;
  readonly devices?: string;
  readonly state?: string;
  readonly extra?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly assets?: readonly HttpAsset[];
  readonly heapBytes?: number;
}

const STARTS: Readonly<Record<string, string>> = {
  FUSB302: "await $.init()",
  HttpServer: "await $.start()",
  UdpSocket: "$.bind()",
  Wifi: 'await $.connect("home")',
};

/** A task that starts every device that needs it. */
function startTask(devices: string): string {
  const steps = [...devices.matchAll(/(\w+): new (\w+)/gu)].flatMap(([, name, kind = ""]) => {
    const start = STARTS[kind]?.replace("$", `program.devices.${name}`);
    return start === undefined ? [] : [`if (!(${start}).ok) return;`];
  });
  return steps.length === 0 ? "" : `program.spawn(async () => { ${steps.join(" ")} });`;
}

async function compile({
  board = "picow",
  devices = SERVER,
  state = "count: 0",
  extra = "",
  files = {},
  assets = [],
  heapBytes,
}: App): Promise<CompileResult> {
  const entry = "src/main.ts";
  const main = `import { board } from "@0xp/panio/board";
    import { Channel, FUSB302, Led, Program, UdpSocket, Wifi, ms, sleep } from "@0xp/panio/std";
    import type { u8 } from "@0xp/panio/hal";
    import { HttpServer } from "@0xp/panio/std/http";
    export const program = new Program(board, { devices: { ${devices} }, state: { ${state} } });
    ${extra}
    ${startTask(devices)}`;
  const routes = Object.entries(files).map(([name, text]) => [`src/api/${name}`, text]);
  return compileProject({
    board: getBoard(board),
    projectRoot: path.relative(process.cwd(), path.join(import.meta.dir, "virtual")),
    entry,
    http: { prefix: "/api", routeFiles: Object.keys(files), assets },
    ...(heapBytes !== undefined && { heapBytes }),
    virtualFiles: { [entry]: main, ...Object.fromEntries(routes) },
  });
}

test("load the entry once, support functions and const handlers, and ignore helpers without handlers", async () => {
  const { diagnostics, report } = await compile({
    devices: `wifi: new Wifi(board.wifi), ${SERVER}`,
    extra: "program.spawn(async () => { program.state.count += 1; });",
    files: {
      "user.ts": `${HTTP}
        import { program } from "../main.ts";
        export function GET(req: Request) {
          program.state.count += 1;
          return new Response(req.path);
        }`,
      "user/route.ts": "export const helper = 2;",
      "bad[helper].ts": "function GET() {}",
      "user/[id].ts": `${HTTP}
        export const POST = (req: Request, { params }: RouteContext<"id">) => new Response(params.id);`,
      "user/[id]/[post].ts": `${HTTP}
        export function PUT(req: Request, ctx: RouteContext<"post" | "id">) { return Response.text(ctx.params.post); }`,
    },
  });
  expect(diagnostics).toEqual([]);
  expect(report?.tasks).toBe(6);
});

test("accept HAL requests and aliased responses with a parameterless context", async () => {
  const { diagnostics } = await compile({
    files: {
      "info.ts": `import type { ServerRequest } from "@0xp/panio/hal";
        import { Response as Reply, type RouteContext } from "@0xp/panio/std";
        export const GET = (req: ServerRequest, ctx: RouteContext) => new Reply(req.path);`,
    },
  });
  expect(diagnostics).toEqual([]);
});

test("ignore helpers that only export types, a default function or a non-handler value", async () => {
  const { diagnostics } = await compile({
    devices: "",
    files: {
      "user.ts": "export default function GET() {}",
      "user/route.ts": "export type POST = string; export const WS = 4;",
    },
  });
  expect(diagnostics).toEqual([]);
});

test.each([
  ["project", { target: "real", link: "linked", projectRoot: "linked", file: "src/main.ts" }],
  ["source", { target: "real/code", link: "real/src", projectRoot: "real", file: "code/main.ts" }],
])("load the entry once in a linked %s directory", async (_, linked) => {
  const { target, link, projectRoot, file } = linked;
  const root = await mkdtemp(path.join(import.meta.dir, "linked-"));
  const code = link === "linked" ? "real/src" : target;
  const main = `import { board } from "@0xp/panio/board";
    import { Program } from "@0xp/panio/std";
    export const program = new Program(board, { state: { count: 0 } });`;
  const route = `import { program } from "../main.ts"; program.spawn(async () => {}); ${GET}`;
  const options = {
    board: getBoard("picow"),
    projectRoot: path.join(root, projectRoot),
    entry: "src/main.ts",
    http: { prefix: "/api", routeFiles: ["page.ts"], assets: [] },
  };
  const noServer = [expect.objectContaining({ code: "ROUTE_SHAPE", severity: "warning", file })];
  try {
    await Bun.write(path.join(root, code, "main.ts"), main);
    await Bun.write(path.join(root, code, "api/page.ts"), route);
    await symlink(path.join(root, target), path.join(root, link));
    const saved = await compileProject(options);
    expect(saved.diagnostics).toEqual(noServer);
    expect(saved.report?.tasks).toBe(1);
    const edited = `${main} program.spawn(async () => {});`;
    const unsaved = await compileProject({ ...options, virtualFiles: { "src/main.ts": edited } });
    expect(unsaved.diagnostics).toEqual(noServer);
    expect(unsaved.report?.tasks).toBe(2);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("typecheck modules that the entry never imports", async () => {
  const { diagnostics } = await compile({
    files: { "invalid.ts": "export const value: number = 'bad';" },
  });
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ file: "src/api/invalid.ts", code: "TS2322" }),
  );
});

test("boot only the entry, active route modules and their dependencies", async () => {
  const task = 'import { program } from "../main.ts"; program.spawn(async () => {});';
  const { diagnostics, report } = await compile({
    extra: 'import "./api/entry.ts";',
    files: {
      "entry.ts": task,
      "live.ts": `import "./dep.ts"; ${GET}`,
      "dep.ts": `import "./nested.ts"; ${task}`,
      "nested.ts": task,
      "unused.ts": `${task} program.state.count += 1; import "./dead.ts";`,
      "dead.ts": task,
    },
  });
  expect(diagnostics).toEqual([]);
  expect(report?.tasks).toBe(8);
});

test.each([
  [
    `${HTTP} export default function GET() {} function h() { return new Response(); } export { h as GET };`,
    "",
  ],
  [
    `${HTTP} export default function handle() { return new Response(); } export { handle as GET };`,
    "",
  ],
  [
    'export { default as GET } from "./_handler.ts";',
    `${HTTP} export default function handle() { return new Response(); }`,
  ],
  ['export * from "@0xp/panio/hal"; export * from "./_handler.ts";', GET],
])("register only the named handler in %s", async (source, helper) => {
  const files = { "page.ts": source, "_handler.ts": helper };
  const { diagnostics } = await compile({ devices: "", files });
  expect(diagnostics).toEqual([
    expect.objectContaining({
      severity: "warning",
      message: expect.stringContaining("HttpServer"),
    }),
  ]);
});

test("a declaration without an implementation does not reserve a route", async () => {
  const files = {
    "info.ts": GET,
    "info/route.ts": `${HTTP} export declare function GET(): Response;`,
  };
  const { diagnostics } = await compile({ files });
  expect(diagnostics).toEqual([]);
});

test.each([
  ["user.ts", "user/route.ts"],
  ["[id].ts", "[slug].ts"],
  ["[id]/posts.ts", "[slug]/likes.ts"],
  ["[id]/[id].ts", ""],
])("diagnose duplicate paths or parameter conflicts under %s", async (first, second) => {
  const files = { [first]: GET, ...(second && { [second]: GET }) };
  const { diagnostics } = await compile({ files });
  expect(diagnostics).toEqual([
    expect.objectContaining({ code: "ROUTE_CONFLICT", severity: "error" }),
  ]);
});

test("reject malformed segments only on files that have handlers", async () => {
  const { diagnostics } = await compile({
    files: { "bad[segment].ts": GET, "other[segment].ts": "export function help() {}" },
  });
  expect(diagnostics).toEqual([
    expect.objectContaining({ code: "ROUTE_SHAPE", file: "src/api/bad[segment].ts" }),
  ]);
});

test.each([
  'GET(req: Request, ctx: RouteContext<"slug">)',
  "POST(req: Request, {params}: {params: {slug: string}})",
  "POST(req: Request, {params}: {params: {id: number}})",
  "GET(req: Request, ctx: { params: { id: string }, extra: number })",
  "GET(req: Request, ctx: { params: { id: string }, [key: string]: unknown })",
  "GET(req: Request, ctx: { params: { id: string }, [key: number]: unknown })",
  "GET(req: Request, ctx: { params: { id: string, [key: number]: string } })",
  "GET(req: Request, ctx: { params: { id: string, (): void } })",
  "GET(req: Request, ctx: { params: { id: string, new (): object } })",
  "GET({ path }: Request)",
  "PATCH(req: Request, ctx: number)",
  "PUT(req: number)",
  "DELETE(req: Request, ctx: RouteContext<'id'>, extra: number)",
  "OPTIONS(socket: WsSocket)",
  "HEAD(req: Response)",
  "WS()",
  "WS(req: Request)",
  "WS(socket: WsSocket, ctx: RouteContext<'other'>)",
])("reject a bad handler signature %s", async (signature) => {
  const body = signature.startsWith("WS") ? "" : "return new Response();";
  const files = { "[id].ts": `${HTTP} export function ${signature} { ${body} }` };
  const { diagnostics } = await compile({ files });
  expect(diagnostics).toEqual([
    expect.objectContaining({ code: "ROUTE_SHAPE", file: "src/api/[id].ts" }),
  ]);
});

test.each([
  "function GET() { return 123; }",
  "function GET() {}",
  'async function POST() { return "bad"; }',
  "function WS(socket: WsSocket) { return new Response(); }",
])("reject the return type of %s", async (handler) => {
  const { diagnostics } = await compile({ files: { "bad.ts": `${HTTP} export ${handler}` } });
  expect(diagnostics).toEqual([
    expect.objectContaining({ code: "ROUTE_SHAPE", file: "src/api/bad.ts" }),
  ]);
});

test("reject an error status without a reason phrase", async () => {
  const { diagnostics } = await compile({
    files: { "gone.ts": `${HTTP} export const GET = () => Response.error("gone", 410);` },
  });
  expect(diagnostics).toEqual([
    expect.objectContaining({ code: "TS2345", file: "src/api/gone.ts" }),
  ]);
});

test("a project directory with the package suffix cannot supply Panio HTTP types", async () => {
  const files = {
    "packages/std/src/http.ts": "export interface Response { status: number }",
    "fake.ts":
      'import type { Response } from "./packages/std/src/http.ts"; export function GET(): Response { return { status: 200 }; }',
  };
  const { diagnostics } = await compile({ files });
  expect(diagnostics).toContainEqual(expect.objectContaining({ code: "ROUTE_SHAPE" }));
});

test("distinguish project types named Request and Response from Panio types", async () => {
  const files = {
    "fake.ts": `interface Request { path: string }
      class Response {}
      export function GET(req: Request) { return new Response(); }`,
  };
  const { diagnostics } = await compile({ files });
  expect(diagnostics.map(({ code }) => code)).toContain("ROUTE_SHAPE");
  expect(diagnostics.map(({ code }) => code)).toContain("DYNAMIC_ALLOC");
});

test("only the Panio response constructor can allocate a reply inside a handler", async () => {
  const { diagnostics } = await compile({
    files: {
      "fake.ts": `import type { ServerReply } from "@0xp/panio/hal";
        declare const Response: new () => ServerReply;
        export function GET() { return new Response(); }`,
    },
  });
  expect(diagnostics).toContainEqual(expect.objectContaining({ code: "DYNAMIC_ALLOC" }));
});

test("detect a WebSocket re-export and warn when the server is absent", async () => {
  const { diagnostics } = await compile({
    devices: "",
    files: {
      "socket.ts": 'export { open as WS } from "./helpers.ts";',
      "helpers.ts": `${HTTP} export async function open(socket: WsSocket) { await socket.close(); }`,
    },
  });
  expect(diagnostics).toEqual([
    expect.objectContaining({
      severity: "warning",
      message: expect.stringMatching(/WebSocket.*HttpServer/u),
    }),
  ]);
});

test("detect async recursion from a route", async () => {
  const { diagnostics } = await compile({
    files: {
      "loop.ts": `${HTTP} export async function GET(): Promise<Response> { return await GET(); }`,
    },
  });
  expect(diagnostics).toEqual([expect.objectContaining({ code: "ASYNC_RECURSION" })]);
});

test("follow channel operations in streaming and SSE response callbacks", async () => {
  const { diagnostics } = await compile({
    extra: QUEUE,
    files: {
      "stream.ts": `${HTTP} import { queue } from "../main.ts";
        export function GET() {
          return Response.stream(async writer => { await queue.recv(); await writer.write("ok"); });
        }
        export function POST() {
          return Response.sse(async writer => { await queue.send(2); });
        }`,
    },
  });
  expect(diagnostics.map(({ code }) => code)).toEqual(["CHANNEL_SPSC", "CHANNEL_SPSC"]);
});

test("requires a Wi-Fi board", async () => {
  const { diagnostics } = await compile({ board: "arduino-nano" });
  expect(diagnostics.map(({ code }) => code)).toContain("NO_RADIO");
});

test("allows only one server", async () => {
  const { diagnostics } = await compile({
    devices: `${SERVER}, other: new HttpServer(board.wifi)`,
  });
  expect(diagnostics).toEqual([
    expect.objectContaining({
      code: "PROGRAM_SHAPE",
      message: expect.stringContaining("HttpServer"),
    }),
  ]);
});

test("checks all four constant option ranges", async () => {
  const options = "port: -1, maxConnections: 9, rxBufferSize: 255, txBufferSize: 65535";
  const { diagnostics } = await compile({
    devices: `web: new HttpServer(board.wifi, { ${options} })`,
  });
  expect(diagnostics.map(({ code }) => code)).toEqual(Array(4).fill("DEVICE_OPTION"));
});

test.each([
  ["rxBufferSize", 65_519],
  ["txBufferSize", 65_525],
])("the largest %s leaves room for its framing in 16 bits", async (option, max) => {
  const codesFor = async (size: number) => {
    const { diagnostics } = await compile({
      devices: `web: new HttpServer(board.wifi, { maxConnections: 1, ${option}: ${size} })`,
    });
    return diagnostics.map(({ code }) => code);
  };
  expect(await codesFor(max)).toEqual([]);
  expect(await codesFor(max + 1)).toEqual(["DEVICE_OPTION"]);
});

test("keeps the radio and devices reached from handlers on core 0", async () => {
  const { diagnostics } = await compile({
    devices: `${SERVER}, led: new Led(board.pins.GP15)`,
    extra: `program.spawn1(async () => {
      program.devices.led.on();
      program.devices.server.isRunning();
    });`,
    files: {
      "led.ts": `${HTTP} import { program } from "../main.ts";
        function turnOff() { program.devices.led.off(); }
        export const GET = () => { turnOff(); return new Response(); };`,
    },
  });
  expect(diagnostics.map(({ code }) => code)).toEqual(["CROSS_CORE_DEVICE", "CROSS_CORE_DEVICE"]);
});

test("a route and core 1 cannot both send on a channel", async () => {
  const { diagnostics } = await compile({
    extra: `${QUEUE}
      program.spawn1(async () => { queue.trySend(1); });`,
    files: {
      "send.ts": `${HTTP} import { queue } from "../main.ts"; export function GET() { queue.trySend(2); return new Response(); }`,
    },
  });
  expect(diagnostics.map(({ code }) => code)).toEqual(["CROSS_CORE_CHANNEL"]);
});

test("multiple connection slots can wait on the same channel through a helper", async () => {
  const extra = QUEUE;
  const files = {
    "read.ts": `${HTTP} import { queue } from "../main.ts";
      async function take() { await queue.recv(); }
      export async function WS(socket: WsSocket) { await take(); }`,
  };
  const { diagnostics } = await compile({ extra, files });
  expect(diagnostics).toEqual([
    expect.objectContaining({ code: "CHANNEL_SPSC", file: "src/api/read.ts" }),
  ]);
  const devices =
    "web: new HttpServer(board.wifi, { maxConnections: 1, port: 0, rxBufferSize: 256, txBufferSize: 65525 })";
  const single = await compile({ extra, files, devices });
  expect(single.diagnostics).toEqual([]);
});

test("route slots can share non-blocking operations on the same core", async () => {
  const files = {
    "try.ts": `${HTTP} import { queue } from "../main.ts";
      export function GET() { queue.trySend(1); queue.tryRecv(); return new Response(); }`,
  };
  const { diagnostics } = await compile({ extra: QUEUE, files });
  expect(diagnostics).toEqual([]);
});

test("follow a channel parameter through helpers for slot and core ownership", async () => {
  const files = {
    "push.ts": `${HTTP} import { queue } from "../main.ts";
      async function push(q: typeof queue) { await q.send(1); }
      async function forward(q: typeof queue) { await push(q); }
      export async function POST() { await forward(queue); return new Response(); }`,
  };
  const multi = await compile({ extra: QUEUE, files });
  expect(multi.diagnostics.map(({ code }) => code)).toEqual(["CHANNEL_SPSC"]);
  const single = await compile({ extra: QUEUE, files, devices: SINGLE });
  expect(single.diagnostics.map(({ code }) => code)).not.toContain("CHANNEL_SPSC");
  const extra = `${QUEUE} program.spawn1(async () => { queue.trySend(2); });`;
  const shared = await compile({ extra, files, devices: SINGLE });
  expect(shared.diagnostics.map(({ code }) => code)).toEqual(["CROSS_CORE_CHANNEL"]);
});

test.each([
  "const { stream } = Response; return stream(write);",
  "const { sse: events } = Response; return events(write);",
  "const stream = Response.stream; return stream(write);",
  "return (Response.stream)(write);",
  'return new Response({ kind: "sse", write });',
  'return new Response({ kind: "stream", write: async () => { await write(); } });',
])("follow the response writer in %s", async (body) => {
  const files = {
    "events.ts": `${HTTP} import { queue } from "../main.ts";
      async function write() { await queue.recv(); }
      export function GET() { ${body} }`,
  };
  const { diagnostics } = await compile({ extra: QUEUE, files });
  expect(diagnostics.map(({ code }) => code)).toEqual(["CHANNEL_SPSC"]);
});

test("a user stream method returning a Response need not invoke its argument", async () => {
  const files = {
    "custom.ts": `${HTTP} import { queue } from "../main.ts";
      function ignore(cb: () => Promise<void>) { return new Response(); }
      const user = { stream: ignore };
      export function GET() { return user.stream(async () => { await queue.recv(); }); }`,
  };
  const { diagnostics } = await compile({ extra: QUEUE, files });
  expect(diagnostics.map(({ code }) => code)).not.toContain("CHANNEL_SPSC");
});

test("detect recursion through a response writer", async () => {
  const files = {
    "loop.ts": `${HTTP}
      async function write() { GET(); }
      export function GET(): Response { return new Response({ kind: "stream", write }); }`,
  };
  const { diagnostics } = await compile({ files });
  expect(diagnostics.map(({ code }) => code)).toEqual(["ASYNC_RECURSION"]);
});

test.each([
  "xs.push(1); return new Response();",
  "return Response.stream(async () => { xs.push(1); });",
  "const { sse } = Response; return sse(async () => { xs.push(1); });",
  'return new Response({ kind: "stream", write: async () => { xs.push(1); } });',
  "const write = async () => { xs.push(1); }; return Response.stream(write);",
])("bound array growth on repeated HTTP requests in %s", async (body) => {
  const files = { "list.ts": `${HTTP} const xs = [1]; export function GET() { ${body} }` };
  const { diagnostics } = await compile({ files, devices: SINGLE });
  expect(diagnostics.map(({ code }) => code)).toEqual(["ARRAY_UNBOUNDED"]);
});

test("only concurrent requests can resize an array during the same handler's iteration", async () => {
  const files = {
    "items.ts": `${HTTP} import { ms, sleep } from "@0xp/panio/std";
      const xs = [1];
      export async function GET() {
        for (const x of xs) { await sleep(ms(x)); }
        xs.pop();
        return new Response();
      }`,
  };
  const multi = await compile({ files });
  expect(multi.diagnostics.map(({ code }) => code)).toEqual(["ARRAY_ITERATION"]);
  const single = await compile({ files, devices: SINGLE });
  expect(single.diagnostics).toEqual([]);
});

test("a route can replace a state array while a task waits", async () => {
  const files = {
    "update.ts": `${HTTP} import { program } from "../main.ts";
      export function PUT() { program.state.xs = [2]; return new Response(); }`,
  };
  const extra =
    "program.spawn(async () => { const xs = program.state.xs; await sleep(ms(1)); xs.pop(); });";
  const { diagnostics } = await compile({ files, state: "xs: [1]", extra });
  expect(diagnostics.map(({ code }) => code)).toContain("ARRAY_REPLACED");
});

const SIZE = "`${xs.length}`";

test.each([
  [
    `Response.stream(async (out) => { await out.write("a"); }, { headers: { "x-a": ${SIZE} } })`,
    [],
  ],
  [
    `new Response({ kind: "stream", write: async (out) => { await out.write("a"); } }, { headers: { "x-a": ${SIZE} } })`,
    [],
  ],
  [
    `Response.stream(async (out) => { await out.write(${SIZE}); }, { status: 201 })`,
    ["ARRAY_REPLACED"],
  ],
])("only what runs behind the head can find an array replaced: %s", async (reply, codes) => {
  const files = {
    "xs.ts": `${HTTP} import { program } from "../main.ts";
      export function PUT() { program.state.xs = [2]; return new Response(); }
      export function GET() { const xs = program.state.xs; return ${reply}; }`,
  };
  const { diagnostics } = await compile({ files, state: "xs: [1]" });
  expect(diagnostics.map(({ code }): string => code)).toEqual(codes);
});

test("computed HTTP option names cannot bypass validation", async () => {
  const devices = 'web: new HttpServer(board.wifi, { ["port"]: -2, ["maxConnections"]: 0 })';
  const { diagnostics } = await compile({ devices });
  expect(diagnostics.map(({ code }) => code)).toEqual(["DEVICE_OPTION", "DEVICE_OPTION"]);
});

test.each([
  ['"", "short", { channel: 0 }', 3],
  [`"${"☀".repeat(11)}", "${"é".repeat(32)}", { channel: 14 }`, 3],
  ['"test", "", { channel: 1.5 }', 1],
  [`"${"é".repeat(16)}", "${"é".repeat(4)}", { channel: 13 }`, 0],
  ['req.path, "", { channel: 1 }', 0],
  ['"open"', 0],
  ['"open", undefined, { channel: 6 }', 0],
  ['"open", undefined, undefined', 0],
] as const)("validate constant access point arguments %s", async (args, count) => {
  const files = {
    "ap.ts": `${HTTP} import { program } from "../main.ts";
      export async function POST(req: Request) {
        const wifi = program.devices.wifi;
        const ap = await wifi.startAp(${args});
        return new Response(ap.ok ? "up" : ap.error);
      }`,
  };
  const { diagnostics } = await compile({
    files,
    devices: `${SERVER}, wifi: new Wifi(board.wifi)`,
  });
  expect(diagnostics.map(({ code }) => code)).toEqual(Array(count).fill("DEVICE_OPTION"));
});

const KEEPERS = `const names = ["a", "b"];
  function keep(name: string) { program.state.note = name; }
  function pick(req: Request) { return req.path; }
  interface Entry { readonly size: number; readonly text: string }
  function wrap(text: string): Entry { return { size: 1, text }; }
  async function load(text: string): Promise<Entry> { await sleep(ms(1)); return wrap(text); }
  function same(text: string) { return text; }
  function again(text: string) { const copy = same(text); return copy; }
  function first(texts: string[]) { return texts[0] ?? "none"; }
  function put(texts: string[], text: string) { texts[0] = text; }`;

test.each([
  "program.state.note = req.path;",
  "program.state.note = params.id;",
  'program.state.note = req.query("a") ?? "b";',
  'program.state.note = params.id === "1" ? "one" : req.url;',
  "const { path: from } = req; const other = from; program.state.note = other;",
  "const entry = { size: 1, text: req.text() }; program.state.note = entry.text;",
  "for (const text of [req.path, req.url]) { program.state.note = text; }",
  "for (const text of [req.path].map((path) => path)) { program.state.note = text; }",
  "program.state.note = pick(req);",
  "keep(params.id);",
  "names[0] = req.path;",
  "names.fill(params.id);",
  "program.state.list[1] = req.path;",
  "program.state.note = wrap(req.path).text;",
  "program.state.note = (await load(req.path)).text;",
  'program.state.note = (params.id === "1" ? wrap("a") : wrap(req.url)).text;',
  'const entries = [wrap("a"), wrap(req.path)]; program.state.note = entries.find(({ size }) => size > 0)!.text;',
  "program.state.note = [wrap(req.path)][0]!.text;",
  "program.state.note = new Array<string>(2).fill(req.path)[0]!;",
  "program.state.note = again(req.path);",
  "program.state.note = first([params.id]);",
  'const texts = ["a"]; put(texts, req.path); program.state.note = first(texts);',
  'names.reduce((all, name) => { program.state.note = all; return req.path; }, "");',
  'program.state.note = again("a"); program.state.note = again(params.id);',
])("only a heap can keep a text of a request in %s", async (body) => {
  const app: App = {
    state: 'note: "none", list: ["a", "b"]',
    files: {
      "[id].ts": `${HTTP} import { program } from "../main.ts";
        import { ms, sleep } from "@0xp/panio/std";
        ${KEEPERS}
        export async function GET(req: Request, { params }: RouteContext<"id">) {
          ${body}
          return new Response(\`\${names.length}\`);
        }`,
    },
  };
  const { diagnostics } = await compile(app);
  expect(diagnostics.map(({ code }) => code)).toEqual(["BORROWED_TEXT"]);
  const kept = await compile({ ...app, heapBytes: 4096 });
  expect(kept.diagnostics).toEqual([]);
});

test("a helper that a route passes its texts to can also return texts that last", async () => {
  const files = {
    "[id].ts": `${HTTP} import { program } from "../main.ts";
      import { ms, sleep } from "@0xp/panio/std";
      ${KEEPERS}
      export async function GET(req: Request) {
        program.state.note = again("literal");
        program.state.note = wrap("literal").text;
        program.state.note = (await load("literal")).text;
        program.state.note = names.map(same)[0]!;
        program.state.note = first(["literal"]);
        const texts = [req.path].map(same);
        const { text } = await load(req.path);
        return Response.text(\`\${again(req.path)} \${text} \${texts[0]!} \${first([req.url])}\`);
      }`,
  };
  const { diagnostics } = await compile({ files, state: 'note: "none"' });
  expect(diagnostics).toEqual([]);
});

test("a channel cannot carry a text of a request", async () => {
  const files = {
    "[id].ts": `${HTTP} import { queue } from "../main.ts";
      function wrap(req: Request) { return { size: 1, text: req.path }; }
      export async function GET(req: Request, { params }: RouteContext<"id">) {
        queue.trySend(params.id);
        await queue.send(req.path);
        queue.trySend(wrap(req).text);
        const got = req.json<{ name: string }>();
        if (got.ok) queue.trySend(got.value.name);
        return new Response();
      }`,
  };
  const extra = "export const queue = new Channel<string, 2>(2);";
  const { diagnostics } = await compile({ files, extra, devices: SINGLE });
  expect(diagnostics.map(({ code }) => code)).toEqual(Array(4).fill("BORROWED_TEXT"));
});

test.each([
  "program.state.note = got.value.name;",
  'program.state.note = got.value.note ?? "none";',
  "const { name: other } = got.value; program.state.note = other;",
  "program.state.note = got.value.owner.name;",
  "for (const text of [got.value.name]) { program.state.note = text; }",
  "owners[0] = got.value.owner;",
  "program.state.note = owned(got.value).name;",
  "const { value } = got; program.state.note = value.name;",
])("only a heap can keep a text from JSON in %s", async (body) => {
  const app: App = {
    state: 'note: "none"',
    files: {
      "save.ts": `${HTTP} import { program } from "../main.ts";
        interface Owner { name: string }
        interface Save extends Owner { note?: string; owner: Owner }
        const owners: Owner[] = [{ name: "nobody" }];
        function owned(save: Save) { return save.owner; }
        export async function POST(req: Request) {
          const got = req.json<Save>();
          if (!got.ok) return Response.json(got.error);
          ${body}
          return Response.json(owners);
        }`,
    },
  };
  const { diagnostics } = await compile(app);
  expect(diagnostics.map(({ code }) => code)).toEqual(["BORROWED_TEXT"]);
  const kept = await compile({ ...app, heapBytes: 4096 });
  expect(kept.diagnostics).toEqual([]);
});

test.each(["i32[]", "string[][]", "{ rows: { xs: u8[] }[] }", "{ xs?: bool[] }"])(
  "only a heap has room for the arrays of %s",
  async (type) => {
    const files = {
      "save.ts": `${HTTP} import type { bool, i32, u8 } from "@0xp/panio/hal";
        export type Used = [bool, i32, u8];
        export function POST(req: Request) {
          const got = req.json<${type}>();
          return Response.json(got.ok);
        }`,
    };
    const { diagnostics } = await compile({ files });
    expect(diagnostics.map(({ code }) => code)).toEqual(["DYNAMIC_ALLOC"]);
    const kept = await compile({ files, heapBytes: 4096 });
    expect(kept.diagnostics).toEqual([]);
  },
);

test.each(["", "<unknown>", "<string | number>", "<{ a: null }>", "<Map<string, number>>"])(
  "a request cannot be read as JSON without a type for it in req.json%s",
  async (type) => {
    const files = {
      "save.ts": `${HTTP} export function POST(req: Request) {
        const got = req.json${type}();
        return Response.json(got.ok);
      }`,
    };
    const { diagnostics } = await compile({ files, heapBytes: 4096 });
    const message = expect.stringContaining("`req.json` needs the type of the value");
    expect(diagnostics).toEqual([expect.objectContaining({ code: "UNSUPPORTED", message })]);
  },
);

const BOXES = `${HTTP} import type { u8 } from "@0xp/panio/hal";
  import { program } from "../main.ts";
  interface Box { xs: u8[]; n: u8 }
  const xs: u8[] = [1, 2];
  const rows: u8[][] = [[1, 2], [3]];
  const boxes: Box[] = [{ xs: [1, 2], n: 1 }];
  const cfg: Box = { xs: [1, 2], n: 3 };
  function change(): u8 {
    xs[0] = 9;
    rows[0]![0] = 9;
    boxes[0]!.xs[0] = 9;
    cfg.xs[0] = 9;
    program.state.count += 1;
    return 3;
  }
  function pair(): { n: u8 } { program.state.count += 1; return { n: 1 }; }
  export type Used = [typeof xs, typeof rows, typeof boxes, typeof cfg, typeof change, typeof pair];`;

function replyWith(value: string): App {
  const get = `export function GET(req: Request) {
    const box = boxes[0]!;
    return Response.json(${value});
  }`;
  return { heapBytes: 4096, files: { "boxes.ts": `${BOXES} ${get}` } };
}

test.each([
  '{ a: req.path === "/" ? [] : xs, b: change() }',
  "{ a: rows[0] ?? xs, b: change() }",
  "[[boxes[0]], change()]",
  "{ a: box, b: change() }",
  "{ ...box, b: change() }",
  "[...rows, [change()]]",
  "{ cfg, b: change() }",
  "{ a: change(), ...pair() }",
])("JSON whose order matters is an error in %s", async (value) => {
  const { diagnostics } = await compile(replyWith(value));
  expect(diagnostics.map(({ code }) => code)).toEqual(["EVALUATION_ORDER"]);
});

test.each([
  "{ b: change(), cfg, box, xs }",
  '{ a: req.path === "/" ? xs : [change()] }',
  "[...xs, box.n, change()]",
  "{ ...pair(), a: change() }",
])("JSON in an order that C keeps can be %s", async (value) => {
  const { diagnostics } = await compile(replyWith(value));
  expect(diagnostics).toEqual([]);
});

test("a text that JSON computes before a `??` needs a heap, one behind it does not", async () => {
  const files = (value: string) => ({
    "text.ts": `${HTTP} export const GET = (req: Request) => Response.json({ a: ${value} });`,
  });
  const before = '(req.path === "/" ? req.path : `hi-${req.path}`) ?? "none"';
  const { diagnostics } = await compile({ files: files(before) });
  expect(diagnostics.map(({ code }) => code)).toEqual(["DYNAMIC_ALLOC"]);
  const kept = await compile({ files: files(before), heapBytes: 4096 });
  expect(kept.diagnostics).toEqual([]);
  const behind = await compile({ files: files('req.query("a") ?? `hi-${req.path}`') });
  expect(behind.diagnostics).toEqual([]);
});

test.each([
  ["const { x } = own.at; own.at.x = 7; return Response.json([x, own]);", []],
  [
    "const { to } = own.at; own.at.x = 7; return Response.json([to?.y ?? 0, own]);",
    ["UNSUPPORTED"],
  ],
])("only parts that are copied leave the struct they are from alone: %s", async (body, codes) => {
  const files = {
    "own.ts": `${HTTP} import type { u8 } from "@0xp/panio/hal";
      interface Own { at?: { x: u8; to?: { y: u8 } } }
      export function GET() {
        const own: Own = { at: { x: 1, to: { y: 2 } } };
        if (!own.at) return Response.json(null);
        ${body}
      }`,
  };
  const { diagnostics } = await compile({ files });
  expect(diagnostics.map(({ code }): string => code)).toEqual(codes);
});

test("names two fields of a struct that would have the same name in C", async () => {
  const files = {
    "twins.ts": `${HTTP} import type { u8 } from "@0xp/panio/hal";
      interface Twins { default: u8; default_: u8 }
      function twins(): Twins { return { default: 3, default_: 4 }; }
      export const GET = () => Response.json(twins());`,
  };
  const { diagnostics } = await compile({ files });
  const message = "the fields `default` and `default_` have the same name in C; rename one of them";
  expect(diagnostics).toEqual([expect.objectContaining({ code: "UNSUPPORTED", message })]);
});

test("a handler can use the texts of its request until it answers", async () => {
  const files = {
    "[id].ts": `${HTTP} import { ms, sleep } from "@0xp/panio/std";
      import { program } from "../main.ts";
      export async function GET(req: Request, { params }: RouteContext<"id">) {
        const texts = [req.path, params.id];
        await sleep(ms(5));
        program.state.count = params.id.length;
        program.state.note = req.path === "/api/1" ? "one" : "other";
        return Response.text(texts.join(","));
      }`,
  };
  const { diagnostics, report } = await compile({ files, state: 'count: 0, note: ""' });
  expect(diagnostics).toEqual([]);
  expect(report?.memory.fits).toBe(true);
});

test("every connection takes a task", async () => {
  const devices = "server: new HttpServer(board.wifi, { maxConnections: 8 })";
  const spawns = (count: number) =>
    Array.from({ length: count }, () => "program.spawn(async () => { await sleep(ms(1)); });");
  const fits = await compile({ devices, extra: spawns(7).join("\n") });
  expect(fits.diagnostics).toEqual([]);
  expect(fits.report?.tasks).toBe(16);
  const { diagnostics } = await compile({ devices, extra: spawns(8).join("\n") });
  expect(diagnostics.map(({ code }) => code)).toEqual(["LIMIT_EXCEEDED"]);
});

function page(urlPath: string, file: string, rawBytes: number): HttpAsset {
  return { urlPath, file, contentType: "text/html; charset=utf-8", rawBytes };
}

test("the flash for the app limits the static files, and two URLs of one file count once", async () => {
  const board = "esp32-c6";
  const room = getBoard(board).flashBytes - 0x1_00_00;
  const index = "src/public/index.html";
  const assets = [page("/", index, room - 1), page("/index.html", index, room - 1)];
  const files = { "ping.ts": GET };
  const full = await compile({ board, files, assets: [...assets, page("/a", "src/public/a", 1)] });
  expect(full.diagnostics).toEqual([]);
  expect(full.report?.http).toEqual({
    routes: 1,
    assets: 3,
    assetBytes: room,
    maxConnections: 4,
    rxBufferSize: 2048,
    txBufferSize: 1024,
  });
  const over = await compile({ board, files, assets: [...assets, page("/a", "src/public/a", 2)] });
  const overflow = { code: "FLASH_OVERFLOW", severity: "warning" };
  expect(over.diagnostics).toEqual([expect.objectContaining(overflow)]);
  expect(over.report?.http?.assetBytes).toBe(room + 1);
});

test("static files that do not fit after their compression are an error", async () => {
  const board = "picow";
  const bytes = new Uint8Array(getBoard(board).flashBytes + 1);
  const assets = [{ ...page("/a", "src/public/a", bytes.length), bytes }];
  const { diagnostics, output } = await compile({ board, assets });
  const overflow = { code: "FLASH_OVERFLOW", severity: "error" };
  expect(diagnostics).toEqual([expect.objectContaining(overflow)]);
  expect(output).toBeUndefined();
});

test.each([
  ['const reply = Response.text("a"); return reply;', "UNSUPPORTED"],
  ['return Response.text(req.header(req.path) ?? "");', "NOT_CONSTANT"],
  ['return new Response("", { headers: { "content-LENGTH": "3" } });', "UNSUPPORTED"],
  ['return Response.text("", { headers: { Connection: "keep-alive" } });', "UNSUPPORTED"],
  ['return new Response("", { headers: { ["Transfer-Encoding"]: "x" } });', "UNSUPPORTED"],
  ['return Response.json({ a: 1 }, { headers: { "Content-Length": "7" } });', "UNSUPPORTED"],
  ["return Response.json(ms(5));", "UNSUPPORTED"],
] as const)("reject what the device cannot answer in %s", async (body, code) => {
  const helpers = `import { ms } from "@0xp/panio/std";`;
  const files = { "reply.ts": `${HTTP} ${helpers} export function GET(req: Request) { ${body} }` };
  const { diagnostics } = await compile({ files });
  expect(diagnostics.map((diagnostic) => diagnostic.code)).toContain(code);
});

test.each([
  "const path = () => req.path; return Response.text(path());",
  "const url = () => { const { url } = req; return url; }; return Response.text(url());",
  'function kind() { return req.header("x-kind") ?? ""; } return Response.text(kind());',
  'const query = () => req.query("a") ?? ""; return Response.text(query());',
  "const body = () => req.text(); return Response.text(body());",
  'const isPath = (text: string) => text === req.path; return Response.text(`${["/"].some(isPath)}`);',
])("a function inside a handler cannot capture its request in %s", async (body) => {
  const files = { "reply.ts": `${HTTP} export function GET(req: Request) { ${body} }` };
  const { diagnostics } = await compile({ files });
  const message = expect.stringContaining("pass it as a parameter");
  expect(diagnostics).toEqual([expect.objectContaining({ code: "UNSUPPORTED", message })]);
});

test("a helper takes its request under a plain name", async () => {
  const files = {
    "reply.ts": `${HTTP} function pick({ path }: Request) { return path; }
      export function GET(req: Request) { return Response.text(pick(req)); }`,
  };
  const { diagnostics } = await compile({ files });
  expect(diagnostics.map(({ code }) => code)).toEqual(["ROUTE_SHAPE"]);
});

test("a response that is sent in pieces formats its texts without a heap", async () => {
  const files = {
    "[id].ts": `${HTTP} ${WRITERS} import { program } from "../main.ts";
      function next(id: number): SseEvent { return { data: "next", retryMs: id }; }
      async function pump(out: ChunkWriter, req: Request) { await out.write("path " + req.path); }
      export function GET(req: Request, { params }: RouteContext<"id">) {
        const sizes = [1, 2];
        return Response.stream(async (out) => {
          await out.write(\`\${params.id} \${sizes.join(",")} \${program.state.count}\`);
          await out.write(params.id);
          await pump(out, req);
        });
      }
      export function POST(req: Request, { params }: RouteContext<"id">) {
        return Response.sse(async (events) => {
          const event: SseEvent = { data: req.text() };
          await events.send(event);
          await events.send({ ...event, id: "2" });
          await events.send(next(3));
          await events.send({ data: \`\${params.id}!\`, event: params.id, id: \`\${sizeOf(req)}\` });
        });
      }
      function sizeOf(req: Request) { return req.path.length; }`,
  };
  const { diagnostics } = await compile({ files });
  expect(diagnostics).toEqual([]);
});

test.each([
  "return Response.stream(async () => { program.state.note = params.id; });",
  "return Response.sse(async () => { program.state.note = params.id; });",
  "async function keep(out: ChunkWriter) { program.state.note = req.path; } return Response.stream(keep);",
])("only a heap can keep a text of a request behind %s", async (body) => {
  const app: App = {
    state: 'note: "none"',
    files: {
      "[id].ts": `${HTTP} ${WRITERS} import { program } from "../main.ts";
        export function GET(req: Request, { params }: RouteContext<"id">) { ${body} }`,
    },
  };
  const { diagnostics } = await compile(app);
  expect(diagnostics.map(({ code }) => code)).toEqual(["BORROWED_TEXT"]);
  const kept = await compile({ ...app, heapBytes: 4096 });
  expect(kept.diagnostics).toEqual([]);
});

const LIVE = `async function send(out: ChunkWriter, size = 1) { await out.write(\`\${size}\`); }
  async function feed(): Promise<Response> { return Response.stream((out) => send(out)); }
  function live() { return Response.stream((out) => send(out)); }`;

test.each([
  [
    'return Response.stream(async ({ write }) => { await write("a"); });',
    "ROUTE_SHAPE",
    "like `out`",
  ],
  ["return Response.stream(send);", "UNSUPPORTED", "only gets its writer"],
  ["await feed(); return new Response();", "UNSUPPORTED", "return this response"],
  ["return Response.stream(async () => live() as never);", "UNSUPPORTED", "return this response"],
  ["[1].forEach(live); return new Response();", "UNSUPPORTED", "return this response"],
  ["[1].forEach(() => live()); return new Response();", "FLOATING_PROMISE", "`await` it"],
  [
    "return Response.stream(async (out) => { [1].forEach((): unknown => send(out)); });",
    "FLOATING_PROMISE",
    "`await` it",
  ],
  ['return Response.stream(async (out) => { out.write("a"); });', "FLOATING_PROMISE", "`await` it"],
  ["return Response.stream(async () => { GET(); });", "ASYNC_RECURSION", "itself"],
] as const)(
  "reject a response in pieces that differs on the device: %s",
  async (body, code, text) => {
    const files = {
      "feed.ts": `${HTTP} ${WRITERS} ${LIVE}
      export async function GET(): Promise<Response> { ${body} }`,
    };
    const { diagnostics } = await compile({ files });
    const message = expect.stringContaining(text);
    expect(diagnostics).toEqual([expect.objectContaining({ code, message })]);
  },
);

test.each([
  ['{ [Math.random() > 0 ? "data" : "data"]: "hello" }', "UNSUPPORTED"],
  ['{ data: "hello", retryMs: -5 }', "NUMBER_RANGE"],
  ['{ data: "hello", retryMs: 1.5 }', "LOSSY_NUMBER"],
])("reject the event %s, whose value the device cannot send", async (event, code) => {
  const files = {
    "events.ts": `${HTTP}
      export const GET = () => Response.sse(async (events) => { await events.send(${event}); });`,
  };
  const { diagnostics } = await compile({ files });
  expect(diagnostics.map((diagnostic): string => diagnostic.code)).toContain(code);
});

test("a response in pieces cannot call its own handler, which is not async either", async () => {
  const files = {
    "feed.ts": `${HTTP}
      export function GET(): Response {
        return Response.stream(async (out) => { GET(); await out.write("a"); });
      }`,
  };
  const { diagnostics } = await compile({ files });
  expect(diagnostics.map(({ code }) => code)).toEqual(["ASYNC_RECURSION"]);
});

function socketApp(body: string, state = "count: 0"): App {
  return {
    state,
    extra: "export const queue = new Channel<string, 2>(2);",
    files: {
      "echo.ts": `${HTTP} import type { u8 } from "@0xp/panio/hal"; import { program, queue } from "../main.ts";
        const names = ["nobody"];
        const kept: (readonly number[])[] = [];
        async function next(socket: WsSocket) { const got = await socket.receive(); return got.ok; }
        async function late(socket: WsSocket, text: string) { await next(socket); await socket.send(text); }
        export async function WS(socket: WsSocket) {
          let last = "none";
          while (true) {
            const msg = await socket.receive();
            if (!msg.ok) return;
            ${body}
          }
        }`,
    },
  };
}

async function socketCodes(app: App): Promise<readonly string[]> {
  const { diagnostics } = await compile(app);
  return [...new Set(diagnostics.map(({ code }) => code))];
}

const IF_TEXT = 'if (msg.value.kind === "text")';
const IF_BYTES = 'if (msg.value.kind === "binary")';
const BYTES = 'const bytes = msg.value.kind === "binary" ? msg.value : undefined;';

test.each([
  [`${IF_TEXT} program.state.note = msg.value.data;`, 'note: "none"', "BORROWED_TEXT"],
  [`${IF_TEXT} names[0] = msg.value.data;`, undefined, "BORROWED_TEXT"],
  [
    `${IF_BYTES} program.state.bytes = msg.value.data;`,
    "bytes: [1] as readonly number[]",
    "DYNAMIC_ALLOC",
  ],
  [`${IF_BYTES} program.state.bytes = [...msg.value.data];`, "bytes: [1]", "DYNAMIC_ALLOC"],
  [`${IF_BYTES} kept.push(msg.value.data);`, undefined, "DYNAMIC_ALLOC"],
])("only a heap can keep what a WebSocket got: %s", async (body, state, code) => {
  const app = socketApp(body, state);
  expect(await socketCodes(app)).toEqual([code]);
  expect(await socketCodes({ ...app, heapBytes: 4096 })).toEqual([]);
});

const PACKETS = "server: new HttpServer(board.wifi), udp: new UdpSocket(board.wifi)";

test.each([
  ["program.state.note = got.value.ip; return new Response();", ["BORROWED_TEXT"]],
  [
    "await program.devices.udp.recv(program.state.bytes); return new Response(got.value.ip);",
    ["BORROWED_TEXT"],
  ],
  ["return new Response(got.value.ip);", []],
])("a route can only borrow the sender of a packet: %s", async (body, codes) => {
  const app: App = {
    devices: PACKETS,
    state: 'note: "none", bytes: [0, 0] as u8[]',
    files: {
      "peer.ts": `${HTTP} import { program } from "../main.ts";
        export async function GET() {
          const got = await program.devices.udp.recv(program.state.bytes);
          if (!got.ok) return new Response("none");
          ${body}
        }`,
    },
  };
  expect(await socketCodes(app)).toEqual(codes);
  expect(await socketCodes({ ...app, heapBytes: 4096 })).toEqual([]);
});

test.each([
  [2, ["BORROWED_TEXT"]],
  [1, []],
])("a route can hold a list of an FUSB302 for %d connections: %j", async (connections, codes) => {
  const app: App = {
    devices: `server: new HttpServer(board.wifi, { maxConnections: ${connections} }),
      pd: new FUSB302(board.i2c0, { sda: board.pins.GP4, scl: board.pins.GP5 })`,
    files: {
      "offers.ts": `${HTTP} import { ms, sleep } from "@0xp/panio/std";
        import { program } from "../main.ts";
        export async function GET() {
          const offers = await program.devices.pd.readCapabilities();
          await sleep(ms(5));
          return Response.json({ count: offers.ok ? offers.value.length : 0 });
        }`,
    },
  };
  expect(await socketCodes(app)).toEqual(codes);
  expect(await socketCodes({ ...app, heapBytes: 4096 })).toEqual([]);
});

test("a message cannot go to the other core, with or without a heap", async () => {
  const app = socketApp(`${IF_TEXT} queue.trySend(msg.value.data);`);
  expect(await socketCodes(app)).toEqual(["BORROWED_TEXT"]);
  expect(await socketCodes({ ...app, heapBytes: 4096 })).toEqual(["UNSUPPORTED"]);
});

test.each([
  `const old = msg.value; await next(socket); if (old.kind === "text") await socket.send(old.data);`,
  `${IF_BYTES} { const { data } = msg.value; await next(socket); await socket.sendBytes(data); }`,
  `${IF_BYTES} for (const byte of msg.value.data) { program.state.count += byte; await next(socket); }`,
  `${IF_TEXT} await late(socket, msg.value.data);`,
  `await socket.send(last); ${IF_TEXT} last = msg.value.data;`,
  `${IF_BYTES} { await next(socket); program.state.count += msg.value.data.length; }`,
  `${IF_BYTES} { const { data } = msg.value; await next(socket); program.state.count += data.length; }`,
  `${IF_TEXT} { const box = { text: msg.value.data }; await next(socket); program.state.count += box.text.length; }`,
  `${BYTES} await next(socket); program.state.count += bytes?.data?.length ?? 0;`,
  `${BYTES} await next(socket); program.state.count += bytes?.data?.[0] ?? 0;`,
  `const box = { last: "" }; ${IF_TEXT} box.last = msg.value.data; await next(socket); await socket.send(box.last);`,
  `const box = { a: "", b: "" }; ${IF_TEXT} { box.a = msg.value.data; box.b = msg.value.data; }
    const more = await socket.receive(); if (more.ok && more.value.kind === "text") { box.a = more.value.data; await socket.send(box.b); }`,
])("only a heap has room for a message besides the next one: %s", async (body) => {
  const app = socketApp(body);
  expect(await socketCodes(app)).toEqual(["BORROWED_TEXT"]);
  expect(await socketCodes({ ...app, heapBytes: 4096 })).toEqual([]);
});

test.each([
  `${IF_TEXT} { last = msg.value.data; await socket.send(last); }`,
  `${IF_BYTES} program.state.bytes = msg.value.data.slice(0, 8);`,
  `${IF_BYTES} { const size = msg.value.data.length; await next(socket); await socket.send(\`\${size}\`); }`,
  `${IF_TEXT} { if (msg.value.data === "skip") { await next(socket); } else { await socket.send(msg.value.data); } }`,
  `let more = await socket.receive(); while (more.ok) { more = await socket.receive(); }`,
  `const old = msg.value; await next(socket); if (msg.ok && old.kind === "text") program.state.count += 1;`,
  `${BYTES} const size = (bytes?.data?.length ?? 0) + (bytes?.data?.[0] ?? 0); await next(socket); program.state.count += size;`,
  `const box = { last: "" }; while (true) { const m = await socket.receive(); if (!m.ok) return;
    if (m.value.kind === "text") { box.last = m.value.data; await socket.send(box.last); } }`,
  `const box = { in: { last: "" }, count: 1 }; while (true) { const m = await socket.receive(); if (!m.ok) return;
    if (m.value.kind === "text") { box.in.last = m.value.data; await socket.send(box.in.last); } }`,
  `${IF_TEXT} { const texts = [msg.value.data, ""]; texts[1] = (await next(socket)) ? "more" : "end"; }`,
  `await socket.sendBytes([]);`,
])("a WebSocket needs no heap for %s", async (body) => {
  expect(await socketCodes(socketApp(body, "count: 0, bytes: [1]"))).toEqual([]);
});

test.each([
  `${IF_BYTES} { const xs = msg.value.data as u8[]; xs.push(1); }`,
  `${IF_BYTES} { const xs = msg.value.data as u8[]; xs[0] = 1; }`,
  `${BYTES} { const xs = bytes!.data as u8[]; xs.push(1); }`,
])("a cast does not let a program change a message: %s", async (body) => {
  const app = socketApp(body);
  expect(await socketCodes(app)).toEqual(["UNSUPPORTED"]);
  expect(await socketCodes({ ...app, heapBytes: 4096 })).toEqual(["UNSUPPORTED"]);
});

test("only programs with a WebSocket route contain any code for one", async () => {
  const { output: plain } = await compile({ files: { "info.ts": GET } });
  const { output: live } = await compile(
    socketApp(`${IF_TEXT} await socket.send(msg.value.data);`),
  );
  expect(plain?.features).toMatchObject({ http: true, ws: false });
  expect(`${plain?.header}${plain?.source}`).not.toContain("panio_ws");
  expect(live?.features).toMatchObject({ http: true, ws: true });
});
