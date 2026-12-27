import { expect, test } from "bun:test";
import path from "node:path";

import { type BoardId, getBoard } from "#boards";
import { type CompileResult, compileProject } from "#compiler";

const SERVER = "server: new HttpServer(board.wifi)";
const HTTP = `import { Response, type Request, type RouteContext, type WsSocket } from "@0xp/panio/std/http";`;
const GET = `${HTTP} export function GET() { return new Response("ok"); }`;

interface App {
  readonly board?: BoardId;
  readonly devices?: string;
  readonly extra?: string;
  readonly files?: Readonly<Record<string, string>>;
}

async function compile({
  board = "picow",
  devices = SERVER,
  extra = "",
  files = {},
}: App): Promise<CompileResult> {
  const entry = "src/main.ts";
  const main = `import { board } from "@0xp/panio/board";
    import { Channel, Led, Program, Wifi } from "@0xp/panio/std";
    import { HttpServer } from "@0xp/panio/std/http";
    export const program = new Program(board, { devices: { ${devices} }, state: { count: 0 } });
    ${extra}`;
  const routes = Object.entries(files).map(([name, text]) => [`src/api/${name}`, text]);
  return compileProject({
    board: getBoard(board),
    projectRoot: path.relative(process.cwd(), path.join(import.meta.dir, "virtual")),
    entry,
    http: { prefix: "/api", routeFiles: Object.keys(files), assets: [] },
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
  expect(report?.tasks).toBe(1);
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

test("typecheck modules that the entry never imports", async () => {
  const { diagnostics } = await compile({
    files: { "invalid.ts": "export const value: number = 'bad';" },
  });
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ file: "src/api/invalid.ts", code: "TS2322" }),
  );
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
  "PATCH(req: Request, ctx: number)",
  "PUT(req: number)",
  "DELETE(req: Request, ctx: RouteContext<'id'>, extra: number)",
  "OPTIONS(socket: WsSocket)",
  "HEAD(req: Response)",
  "WS()",
  "WS(req: Request)",
  "WS(socket: WsSocket, ctx: RouteContext<'other'>)",
])("reject a bad handler signature %s", async (signature) => {
  const files = { "[id].ts": `${HTTP} export function ${signature} {}` };
  const { diagnostics } = await compile({ files });
  expect(diagnostics).toEqual([
    expect.objectContaining({ code: "ROUTE_SHAPE", file: "src/api/[id].ts" }),
  ]);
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
    files: { "loop.ts": "export async function GET(): Promise<void> { await GET(); }" },
  });
  expect(diagnostics).toEqual([expect.objectContaining({ code: "ASYNC_RECURSION" })]);
});

test("follow channel operations in streaming and SSE response callbacks", async () => {
  const { diagnostics } = await compile({
    extra: "export const queue = new Channel<number, 2>(2);",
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
  const options = "port: -1, maxConnections: 9, rxBufferSize: 255, txBufferSize: 65536";
  const { diagnostics } = await compile({
    devices: `web: new HttpServer(board.wifi, { ${options} })`,
  });
  expect(diagnostics.map(({ code }) => code)).toEqual(Array(4).fill("DEVICE_OPTION"));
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
    devices: "web: new HttpServer(board.wifi, { maxConnections: 1 })",
    extra: `export const queue = new Channel<number, 2>(2);
      program.spawn1(async () => { queue.trySend(1); });`,
    files: {
      "send.ts": 'import { queue } from "../main.ts"; export function GET() { queue.trySend(2); }',
    },
  });
  expect(diagnostics.map(({ code }) => code)).toEqual(["CROSS_CORE_CHANNEL"]);
});

test("multiple connection slots can wait on the same channel through a helper", async () => {
  const extra = "export const queue = new Channel<number, 2>(2);";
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
    "web: new HttpServer(board.wifi, { maxConnections: 1, port: 0, rxBufferSize: 256, txBufferSize: 65535 })";
  const single = await compile({ extra, files, devices });
  expect(single.diagnostics).toEqual([]);
});
