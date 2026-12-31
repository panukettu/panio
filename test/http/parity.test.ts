import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import path from "node:path";

import { build, doctor } from "@0xp/panio";
import { Simulator } from "@0xp/panio/hal-sim";

import { type WebFile, bundleWeb } from "#web";

const HTTP = `import { Response, type Request, type RouteContext } from "@0xp/panio/std/http";\n`;
const PAGE = `<!doctype html><title>Panio</title>${"<p>Served from flash</p>".repeat(60)}`;

type Files = Readonly<Record<string, string>>;

const JSON_FILES: Files = {
  "src/api/json/reading.ts": `${HTTP}
    import type { f32, i32, u16, u8 } from "@0xp/panio/hal";
    interface Position { x: i32; y: i32 }
    interface Reading {
      id: u8; temperature: f32; broken: f32; ok: boolean; mode: "auto" | "manual"; at: Position;
      note?: string; limit?: u16; default: u8; ID: u16; "user-id": i32;
    }
    function read(req: Request, id: u8): Reading {
      const note = req.query("note");
      const reading: Reading = {
        id, temperature: 21.5, broken: Math.sqrt(-id), ok: id > 3, mode: "auto",
        at: { x: -id, y: 70_000 }, default: id, ID: 512, "user-id": -7,
      };
      return note === undefined ? reading : { ...reading, mode: "manual", note, limit: 300 };
    }
    export const GET = (req: Request) => Response.json(read(req, 7));`,
  "src/api/json/shape/[kind].ts": `${HTTP}
    import type { u8 } from "@0xp/panio/hal";
    type Shape =
      | { kind: "circle"; radius: u8 }
      | { kind: "box"; size: { width: u8; height: u8 }; label?: string }
      | { kind: "none" };
    function shapeOf(kind: string): Shape {
      if (kind === "circle") return { kind: "circle", radius: 4 };
      return kind === "box" ? { kind: "box", size: { width: 2, height: 3 } } : { kind: "none" };
    }
    export const GET = (req: Request, { params }: RouteContext<"kind">) =>
      Response.json({ params, shape: shapeOf(params.kind) }, {
        status: 203,
        headers: { "x-kind": params.kind },
      });`,
  "src/api/json/inline/[id].ts": `${HTTP}
    import type { u8 } from "@0xp/panio/hal";
    import { program } from "../../../main.ts";
    const history: u8[] = [];
    const LEVELS: readonly u8[] = [3, 5, 8];
    const LIMITS = { low: 1, high: { value: 9, unit: "C" } } as const;
    export const GET = (req: Request, { params }: RouteContext<"id">) => {
      const name = req.query("name");
      return Response.json({
        id: params.id,
        msg: \`hi "\${name ?? "you"}" #\${LEVELS.length}\`,
        sum: "a" + params.id,
        xs: [1, -2, LEVELS.length, 2.5],
        rows: [[1, 2], [], [\`r\${params.id}\`, null, true]],
        name,
        first: name ?? null,
        level: LEVELS[params.id.length + 2],
        gone: [LEVELS[params.id.length + 2]],
        missing: undefined,
        nothing: null,
      });
    };
    export function PUT(req: Request) {
      const name = req.query("name");
      for (const level of [10, 20, 30, 40]) {
        if (history.length === 3) history.shift();
        history.push(level);
      }
      const some: { b?: u8; c: u8 } = { b: 2, c: 3 };
      const none: { b?: u8; c: u8 } = { c: 3 };
      return Response.json({
        list: history,
        doubled: LEVELS.map((level) => level * 2),
        all: [0, ...LEVELS, 9],
        joined: LEVELS.join("/"),
        limits: LIMITS,
        state: { samples: program.state.samples, on: program.state.restarting },
        choice: name ? { some: name } : [],
        merged: [{ a: 1, b: 1, ...some }, { a: 1, b: 1, ...none }, { ...some, c: 4 }],
      });
    }`,
  "src/api/json/value/[name].ts": `${HTTP}
    export function GET(req: Request, { params }: RouteContext<"name">) {
      switch (params.name) {
        case "null":
          return Response.json(null);
        case "text":
          return Response.json("π \\"quoted\\"\\n", { headers: { "content-type": "text/x-json" } });
        case "path":
          return Response.json(req.path);
        default:
          return Response.json([]);
      }
    }`,
  "src/api/json/long.ts": `${HTTP}
    export const GET = (req: Request) =>
      Response.json({ text: \`\${req.header("x-long") ?? ""}!\` });
    export const POST = (req: Request) => Response.json([req.text()]);`,
  "src/api/json/settings.ts": `${HTTP}
    import type { f32, i16, i32, i8, u16, u32, u8 } from "@0xp/panio/hal";
    interface Settings {
      name: string; level: u8; offset: i8; port: u16; delta: i16; total: u32; count: i32;
      ratio: f32; on: boolean; mode: "auto" | "manual"; at: { x: i32; y?: i32 };
      note?: string; ID?: u8; default?: "yes" | "no";
    }
    export function POST(req: Request) {
      const settings = req.json<Settings>();
      return settings.ok
        ? Response.json({ settings: settings.value, bytes: settings.value.name.length })
        : Response.json({ error: settings.error }, { status: 400 });
    }`,
  "src/api/json/optional.ts": `${HTTP}
    import type { u8 } from "@0xp/panio/hal";
    interface Own { n: u8; pos?: { x: u8 } | undefined }
    interface Some { a?: u8; b: u8 }
    function make(req: Request): { n?: u8 } | undefined {
      return req.query("n") === undefined ? undefined : { n: 3 };
    }
    function first(): { a: u8 } { return { a: 1 }; }
    export function GET(req: Request) {
      const own: Own = { n: 1 };
      own.pos = { x: 1 };
      if (own.pos) own.pos.x = 5;
      const gone: Own = { n: 1, pos: { x: 1 } };
      gone.pos = undefined;
      const some: Some = req.query("n") === undefined ? { b: 4 } : { a: 3, b: 4 };
      return Response.json({
        default: 3, default_: 4,
        n: (make(req) ?? { n: 1 }).n,
        own, pos: own.pos, isGone: gone.pos === undefined, gone,
        merged: { ...first(), ...some },
        listed: [0, ...[\`hi-\${req.path}\`]],
      });
    }`,
  "src/api/json/ratio.ts": `${HTTP}
    import type { u8 } from "@0xp/panio/hal";
    type Ratio = { kind: 1; x: u8 } | { kind: 2.5; y: u8 };
    export function POST(req: Request) {
      const ratio = req.json<Ratio>();
      return ratio.ok ? Response.json(ratio.value) : Response.json(ratio.error, { status: 400 });
    }`,
  "src/api/json/command.ts": `${HTTP}
    import type { i32, u8 } from "@0xp/panio/hal";
    type Command =
      | { type: "move"; to: { x: i32; y: i32 }; fast?: boolean }
      | { type: "say"; text: string }
      | { type: "stop" }
      | { type: "wait" };
    function describe(command: Command) {
      switch (command.type) {
        case "move":
          return { x: command.to.x, y: command.to.y, fast: command.fast ?? false };
        default:
          return { x: 0, y: 0, fast: false };
      }
    }
    export function POST(req: Request) {
      const command = req.json<Command>();
      return command.ok
        ? Response.json({ command: command.value, target: describe(command.value) })
        : Response.json(command.error, { status: 400 });
    }
    export function PUT(req: Request) {
      const level = req.json<u8>();
      return level.ok ? Response.json(level.value) : Response.text(level.error, { status: 400 });
    }`,
};

const STREAM_FILES: Files = {
  "src/api/stream/[name].ts": `${HTTP}
    import { log, ms, sleep } from "@0xp/panio/std";
    import type { u8 } from "@0xp/panio/hal";
    export function GET(req: Request, { params }: RouteContext<"name">) {
      const mark = req.query("mark") ?? "-";
      const sizes: u8[] = [3];
      if (params.name !== "bob") sizes.push(5);
      let total = 0;
      return Response.stream(async (out) => {
        log(\`streaming \${params.name}\`);
        for (const size of sizes) {
          total += size;
          await out.write(\`\${params.name} \${size}\${mark}\\n\`);
          await sleep(ms(5));
        }
        const empty = await out.write("");
        await out.write(\`\${req.path} \${empty.ok} \${total} \${out.isOpen()}\`);
      }, { status: 203, headers: { "x-name": params.name } });
    }
    export async function PUT(req: Request, { params }: RouteContext<"name">) {
      await sleep(ms(1));
      return Response.stream(async (out) => {
        await sleep(ms(1));
        await out.write(params.name);
      });
    }`,
  "src/api/stream/late.ts": `${HTTP}
    import { ms, sleep } from "@0xp/panio/std";
    export async function GET(req: Request) {
      const name = req.query("name") ?? "nobody";
      await sleep(ms(2));
      const size = name.length;
      if (size > 5) {
        return Response.text(\`\${name} is too long\`, { status: 400 });
      }
      return Response.stream(async (out) => {
        await out.write(req.path);
        for (let i = 0; i < 3; i += 1) {
          await sleep(ms(1));
          if (i === 2) return;
          await out.write(\` \${name}\${i + size}\`);
        }
      }, { headers: { "content-type": "text/x-late" } });
    }`,
  "src/api/stream/named.ts": `${HTTP}
    import { ms, sleep } from "@0xp/panio/std";
    import type { ChunkWriter } from "@0xp/panio/std/http";
    async function pump(out: ChunkWriter, from: number) {
      for (let i = from; i > 0; i -= 1) {
        const sent = await out.write(\`\${i},\`);
        if (!sent.ok) return;
        await sleep(ms(1));
      }
    }
    async function countDown(out: ChunkWriter) {
      await pump(out, 3);
      await out.write("done");
    }
    const { stream } = Response;
    function reply(req: Request) {
      const from = req.text().length;
      return stream(async (out) => pump(out, from), { status: 202 });
    }
    export const GET = () => Response.stream(countDown);
    export const POST = (req: Request) =>
      new Response({ kind: "stream", write: async (out) => { await pump(out, 2); } }, { status: 201 });
    export const PUT = (req: Request) =>
      req.text() === "" ? Response.stream(async () => {}) : reply(req);`,
  "src/api/stream/awaited.ts": `${HTTP}
    import { ms, sleep } from "@0xp/panio/std";
    import type { ChunkWriter } from "@0xp/panio/std/http";
    async function word() { await sleep(ms(1)); return "word"; }
    async function template(out: ChunkWriter) { return out.write(\`\${await word()};\`); }
    async function whole(out: ChunkWriter) { return out.write(await word()); }
    export const GET = () =>
      Response.stream(async (out) => {
        const first = await template(out);
        const second = await whole(out);
        await out.write(\`|\${first.ok} \${second.ok}\`);
      });`,
  "src/api/stream/fit.ts": `${HTTP}
    export const POST = (req: Request) =>
      Response.stream(async (out) => {
        const sent = await out.write(req.text());
        const more = await out.write(\`\${req.text()}!\`);
        await out.write(\`|\${sent.ok ? "sent" : sent.error} \${more.ok ? "sent" : more.error}\`);
      });`,
  "src/api/events/all.ts": `${HTTP}
    export function GET(req: Request) {
      return Response.sse(async (events) => {
        await events.send({ event: "begin", id: "1", retryMs: 3000, data: "one\\ntwo\\r\\nthree\\rfour\\n" });
        await events.send({ data: \`at \${req.path}\\n\${req.method}\`, id: \`\${req.path.length}\` });
        await events.send({ data: "" });
        const event = await events.send({ event: "a\\nb", data: "never" });
        const id = await events.send({ id: \`a\\r\${req.path}\`, data: "never" });
        await events.send({ data: \`\${event.ok ? "sent" : event.error} \${id.ok ? "sent" : id.error}\` });
      });
    }`,
  "src/api/events/fit.ts": `${HTTP}
    import type { SseEvent } from "@0xp/panio/std/http";
    export const POST = (req: Request) =>
      Response.sse(async (events) => {
        const id = req.query("id");
        const event: SseEvent = { data: req.text(), retryMs: 7 };
        const sent = await events.send({ event: req.query("event") ?? "e", id: id ?? "0", data: req.text() });
        const again = await events.send(event);
        const named = await events.send({ ...event, event: "named" });
        await events.send({
          data: \`\${sent.ok ? "sent" : sent.error} \${again.ok ? "sent" : again.error} \${named.ok ? "sent" : named.error}\`,
        });
      }, { headers: { "Cache-Control": "no-store", "x-id": req.query("id") ?? "none" } });
    export const PUT = (req: Request) =>
      new Response({
        kind: "sse",
        write: async (events) => {
          const { ok } = await events.send({ data: req.text() });
          await events.send({ data: \`\${ok}\` });
        },
      }, { status: 201, headers: { "x-size": \`\${req.text().length}\` } });`,
  "src/api/events/union.ts": `${HTTP}
    import type { u32 } from "@0xp/panio/hal";
    type Notice =
      | { event: "retry"; data: string; retryMs: u32 }
      | { event: "msg"; data: string; id: string };
    function noticeOf(isRetry: boolean): Notice {
      return isRetry
        ? { event: "retry", data: "later", retryMs: 3_000_000_000 }
        : { event: "msg", data: "now", id: "7" };
    }
    export const GET = () =>
      Response.sse(async (events) => {
        for (const isRetry of [true, false]) await events.send(noticeOf(isRetry));
      });`,
  "src/api/events/head.ts": `${HTTP}
    export const POST = (req: Request) =>
      Response.sse(async (events) => { await events.send({ data: "sent" }); }, {
        status: 431,
        headers: { "x-fill": req.text() },
      });`,
  "src/api/events/live.ts": `${HTTP}
    import { log, ms, sleep } from "@0xp/panio/std";
    export const GET = () =>
      Response.sse(async (events) => {
        await events.send({ event: "ready", data: "now" });
        while (events.isOpen()) {
          await sleep(ms(2));
        }
        const late = await events.send({ data: "late" });
        log(\`live \${late.ok ? "sent" : late.error}\`);
      });`,
  "src/api/events/busy.ts": `${HTTP}
    import { log } from "@0xp/panio/std";
    export const GET = () =>
      Response.stream(async (out) => {
        await out.write("busy");
        let rounds = 0;
        while (out.isOpen()) {
          await out.write("");
          rounds += 1;
        }
        log(\`busy \${rounds > 0}\`);
      });`,
};

const FILES: Files = {
  "panio.config.ts": `import { defineConfig } from "@0xp/panio";
    export default defineConfig({ board: "picow" });`,
  "src/main.ts": `import { board } from "@0xp/panio/board";
    import { HttpServer, Program, Wifi, log, ms, sleep } from "@0xp/panio/std";

    export const program = new Program(board, {
      devices: {
        wifi: new Wifi(board.wifi),
        server: new HttpServer(board.wifi, {
          port: 0,
          maxConnections: 3,
          rxBufferSize: 1024,
          txBufferSize: 256,
        }),
      },
      state: { visits: 0, restarting: false, note: "none", samples: [4, 5, 6] },
    });

    const { wifi, server } = program.devices;

    program.spawn(async () => {
      const early = await server.start();
      log(\`early \${early.ok ? "started" : early.error}\`);
      const ap = await wifi.startAp("panio-setup", "password", { channel: 6 });
      await wifi.connect("home-net");
      if (ap.ok) {
        log(\`ap \${ap.value.ssid} \${ap.value.ip} \${ap.value.channel} \${wifi.isApActive()}\`);
      }
      await server.start();
      const twice = await server.start();
      log(\`twice \${twice.ok ? "started" : twice.error}\`);
      log(\`running \${server.isRunning()}\`);
      log(\`port \${server.port()}\`);
      while (!program.state.restarting) {
        await sleep(ms(5));
      }
      await sleep(ms(20));
      await server.stop();
      log(\`stopped \${server.isRunning()} \${server.port()}\`);
      await server.start();
      log(\`port \${server.port()}\`);
    });`,
  "src/api/ping.ts": `${HTTP}
    import { program } from "../main.ts";
    export function GET() {
      program.state.visits += 1;
      return Response.text("pong");
    }
    export const DELETE = () => {
      program.state.visits = 0;
      return new Response("", { status: 204 });
    };`,
  "src/api/visits.ts": `${HTTP}
    import { program } from "../main.ts";
    export const GET = () => Response.html(\`<b>\${program.state.visits}</b>\`);`,
  "src/api/user/[id].ts": `${HTTP}
    export function GET(req: Request, { params }: RouteContext<"id">) {
      const greeting = req.query("greeting") ?? "hello";
      const mark = req.query("mark");
      if (mark) {
        return Response.text(\`\${greeting} \${params.id}\${mark} \${params.id.length}\`);
      }
      return Response.text(\`\${greeting} \${params.id}\`);
    }`,
  "src/api/user/me.ts": `${HTTP}
    export const GET = (req: Request) => Response.text(\`\${req.method} \${req.path} \${req.url}\`);`,
  "src/api/echo.ts": `${HTTP}
    function reply(req: Request) {
      const kind = req.header("X-Kind") ?? "none";
      return new Response(req.text(), {
        status: kind === "teapot" ? 418 : 201,
        headers: { "Content-Type": "text/x-echo", "X-Kind": kind, "x-size": \`\${req.text().length}\` },
      });
    }
    export const POST = (req: Request) => reply(req);
    export const PUT = async (req: Request) => reply(req);`,
  "src/api/redirect.ts": `${HTTP}
    export function GET(req: Request) {
      const to = req.query("to");
      return to ? Response.redirect(\`/api/user/\${to}\`, 303) : Response.redirect("/api/ping");
    }`,
  "src/api/moved.ts": `${HTTP}
    import { ms, sleep } from "@0xp/panio/std";
    import { program } from "../main.ts";
    async function find() {
      await sleep(ms(5));
      return "/api/ping";
    }
    async function count() {
      await sleep(ms(5));
      return 7;
    }
    function status() {
      return program.state.restarting ? 301 : 307;
    }
    export async function GET() {
      return Response.redirect(await find());
    }
    export async function POST() {
      return Response.redirect(\`/api/user/\${await count()}?mark=\${status()}\`, status());
    }`,
  "src/api/error.ts": `${HTTP}
    import { program } from "../main.ts";
    function status() {
      return program.state.restarting ? 503 : 409;
    }
    export function GET(req: Request) {
      const id = req.query("id");
      return id ? Response.error(\`no user \${id}\`, 404) : Response.error("out of order");
    }
    export const PUT = (req: Request) => Response.error(req.text(), status());`,
  "src/api/names/[default]/[ID]/[$id]/[int].ts": `${HTTP}
    export function GET(req: Request, { params }: RouteContext<"default" | "ID" | "$id" | "int">) {
      return Response.text(\`\${params.default} \${params.ID} \${params.$id} \${params.int}\`);
    }`,
  "src/api/repeat.ts": `${HTTP}
    export function GET(req: Request) {
      let size = 0;
      for (let i = 0; i < 20; i += 1) {
        size += (req.query("plain") ?? "").length + (req.query("coded") ?? "").length;
      }
      return Response.text(\`\${size} \${req.query("coded") ?? ""}\`);
    }`,
  "src/api/log.ts": `${HTTP}
    import { log } from "@0xp/panio/std";
    export function POST(req: Request) {
      log("log begins");
      log(req.text());
      log("log ends");
      return new Response();
    }`,
  "src/api/long.ts": `${HTTP}
    export const GET = (req: Request) => Response.text(\`\${req.text()}\${req.header("x-long") ?? ""}!\`);`,
  "src/api/async-wait.ts": `${HTTP}
    import { log, ms, sleep } from "@0xp/panio/std";
    export async function GET(req: Request) {
      const name = req.query("name") ?? "nobody";
      log(\`waiting \${name} on \${req.path}\`);
      log(name);
      await sleep(ms(150));
      return Response.text(\`waited \${name} at \${req.path}\`);
    }`,
  "src/api/restart.ts": `${HTTP}
    import { program } from "../main.ts";
    export function POST() {
      program.state.restarting = true;
      return new Response("", { status: 202 });
    }`,
  ...JSON_FILES,
  ...STREAM_FILES,
  "src/web/public/index.html": PAGE,
  "src/web/public/app.css": "body { color: teal }",
  "src/web/public/sub/index.html": "<h1>Sub</h1>",
  "src/shared/names.ts": `export const NAME = "Panel";`,
  "src/web/panel/index.html": `<!doctype html><link rel="stylesheet" href="./style.css">
    <a href="/api/ping">ping</a><script type="module" src="./panel.ts"></script>`,
  "src/web/panel/panel.ts": `import { NAME } from "../../shared/names.ts";
    document.title = NAME + ": π";`,
  "src/web/panel/style.css": "a { color: teal }",
};

/** What both serve of the pages above. */
async function bundlePages(): Promise<readonly WebFile[]> {
  const projectRoot = await createProject(FILES);
  const { files } = await bundleWeb({ projectRoot, directory: "src/web" });
  await rm(projectRoot, { recursive: true });
  return files;
}

/** Keeps texts of a request, which takes a heap. */
const HEAP_FILES: Files = {
  ...FILES,
  "panio.config.ts": `import { defineConfig } from "@0xp/panio";
    export default defineConfig({ board: "picow", memory: { heap: 8192 } });`,
  "src/api/notes/[name].ts": `${HTTP}
    import { program } from "../../main.ts";
    const names = ["first"];
    export function PUT(req: Request, { params }: RouteContext<"name">) {
      const note = req.text();
      names.push(params.name);
      program.state.note = note;
      return Response.text(\`\${params.name}: \${note}\`, { status: 201 });
    }
    export const GET = (req: Request) =>
      Response.text(\`\${names.join(",")} \${program.state.note} \${program.state.note.length} \${req.query("q") ?? "-"}\`);`,
  "src/api/json/list.ts": `${HTTP}
    import type { i32, u8 } from "@0xp/panio/hal";
    import { program } from "../../main.ts";
    interface Entry { name: string; levels: u8[]; at?: { x: i32 }; tags?: string[] }
    const kept: Entry[] = [];
    export function POST(req: Request) {
      const entries = req.json<Entry[]>();
      if (!entries.ok) return Response.json({ error: entries.error, kept }, { status: 400 });
      kept.splice(0, kept.length, ...entries.value);
      for (const { name, levels } of kept) {
        program.state.note = name;
        levels.push(9);
      }
      return Response.json({ kept, count: kept.length, note: program.state.note });
    }
    export function DELETE() {
      kept.length = 0;
      program.state.note = "none";
      return Response.json(kept);
    }`,
  "src/api/json/config.ts": `${HTTP}
    import type { u8 } from "@0xp/panio/hal";
    const cfg: { deep: { levels: u8[] }; n: u8 } = { deep: { levels: [1, 2] }, n: 3 };
    export function GET(req: Request) {
      cfg.deep.levels[0] = 9;
      const text = (req.path === "/" ? req.path : \`hi-\${req.path}\`) ?? "none";
      return Response.json({ cfg, text, joined: [1, 2].join("-") ?? "none" });
    }`,
};

interface Server {
  readonly logs: string[];
  /** Resolves with the exit code of a process. */
  readonly stop: () => Promise<number | void>;
}

interface Exchange {
  readonly name: string;
  readonly path: string;
  readonly request?: RequestInit;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string | null>>;
  readonly body?: string;
  /** What the body is as JSON, in which the order of keys means nothing. */
  readonly json?: unknown;
}

const TEXT = "text/plain; charset=utf-8";
const HTML = "text/html; charset=utf-8";
const CSS = "text/css; charset=utf-8";
const SCRIPT = "text/javascript; charset=utf-8";

const EXCHANGES: readonly Exchange[] = [
  {
    name: "a constant text",
    path: "/api/ping",
    status: 200,
    headers: { "content-type": TEXT, "content-length": "4" },
    body: "pong",
  },
  {
    name: "a template with the state of the program",
    path: "/api/visits",
    status: 200,
    headers: { "content-type": HTML },
    body: "<b>1</b>",
  },
  {
    name: "a reply without content",
    path: "/api/ping",
    request: { method: "DELETE" },
    status: 204,
    body: "",
  },
  { name: "a parameter", path: "/api/user/42", status: 200, body: "hello 42" },
  {
    name: "decoded parameters and queries",
    path: "/api/user/J%C3%B6rg%20%F0%9F%98%80?greeting=hei+hei&x=1&mark=%21%26",
    status: 200,
    body: "hei hei Jörg 😀!& 7",
  },
  { name: "an empty query", path: "/api/user/7?greeting=&mark=", status: 200, body: " 7" },
  {
    name: "a static segment before a parameter",
    path: "/api/user/me?a=b%20c",
    status: 200,
    body: "GET /api/user/me /api/user/me?a=b%20c",
  },
  {
    name: "a body and headers",
    path: "/api/echo",
    request: { method: "POST", body: "π = 3", headers: { "x-kind": "circle" } },
    status: 201,
    headers: { "content-type": "text/x-echo", "x-kind": "circle", "x-size": "5" },
    body: "π = 3",
  },
  {
    name: "a status from a header in an async handler",
    path: "/api/echo",
    request: { method: "PUT", body: "short", headers: { "x-kind": "teapot" } },
    status: 418,
    headers: { "x-kind": "teapot" },
    body: "short",
  },
  {
    name: "a redirect",
    path: "/api/redirect",
    status: 302,
    headers: { location: "/api/ping" },
    body: "",
  },
  {
    name: "a redirect to a template",
    path: "/api/redirect?to=9",
    status: 303,
    headers: { location: "/api/user/9" },
    body: "",
  },
  {
    name: "a redirect to a text that the handler waits for",
    path: "/api/moved",
    status: 302,
    headers: { location: "/api/ping" },
    body: "",
  },
  {
    name: "a redirect to a template with a value that the handler waits for",
    path: "/api/moved",
    request: { method: "POST" },
    status: 307,
    headers: { location: "/api/user/7?mark=307" },
    body: "",
  },
  {
    name: "an error",
    path: "/api/error",
    status: 500,
    headers: { "content-type": TEXT, "content-length": "12" },
    body: "out of order",
  },
  {
    name: "an error with a status and a template",
    path: "/api/error?id=9",
    status: 404,
    headers: { "content-type": TEXT },
    body: "no user 9",
  },
  {
    name: "an error with a status that the program computes",
    path: "/api/error",
    request: { method: "PUT", body: "busy" },
    status: 409,
    headers: { "content-type": TEXT },
    body: "busy",
  },
  {
    name: "parameters whose names mean something in C",
    path: "/api/names/a/b/c/d",
    status: 200,
    body: "a b c d",
  },
  {
    name: "queries that are longer together than the memory for decoded ones",
    path: `/api/repeat?plain=${"x".repeat(520)}&coded=${"a%20b+=".repeat(20)}`,
    status: 200,
    body: `${20 * (520 + 100)} ${"a b =".repeat(20)}`,
  },
  {
    name: "HEAD with the handler for GET",
    path: "/api/ping",
    request: { method: "HEAD" },
    status: 200,
    headers: { "content-type": TEXT, "content-length": "4" },
    body: "",
  },
  {
    name: "a method that the route does not have",
    path: "/api/ping",
    request: { method: "POST", body: "x" },
    status: 405,
    headers: { allow: "GET, DELETE, HEAD" },
  },
  {
    name: "HEAD without a handler for GET",
    path: "/api/echo",
    request: { method: "HEAD" },
    status: 405,
    headers: { allow: "POST, PUT" },
  },
  { name: "an unknown route", path: "/api/nothing", status: 404 },
  { name: "an unknown file", path: "/nothing.css", status: 404 },
  {
    name: "a request that is larger than its buffer",
    path: "/api/echo",
    request: { method: "POST", body: "x".repeat(20_000) },
    status: 413,
  },
  {
    name: "a response that is larger than its buffer",
    path: "/api/long",
    request: { headers: { "x-long": "x".repeat(256) } },
    status: 500,
  },
  {
    name: "a response that fills its buffer",
    path: "/api/long",
    request: { headers: { "x-long": "x".repeat(255) } },
    status: 200,
    body: `${"x".repeat(255)}!`,
  },
  {
    name: "a page that is larger than the buffer for responses",
    path: "/",
    status: 200,
    headers: { "content-type": HTML },
    body: PAGE,
  },
  { name: "the file of a page", path: "/index.html", status: 200, body: PAGE },
  {
    name: "a style sheet",
    path: "/app.css",
    status: 200,
    headers: { "content-type": CSS },
    body: "body { color: teal }",
  },
  { name: "the page of a directory", path: "/sub", status: 200, body: "<h1>Sub</h1>" },
  { name: "a directory with a slash", path: "/sub/", status: 200, body: "<h1>Sub</h1>" },
  { name: "a file with a slash", path: "/app.css/", status: 404 },
  { name: "a file in another case", path: "/APP.CSS", status: 404 },
  { name: "the page of a directory in another case", path: "/SUB", status: 404 },
  { name: "a link to a file", path: "/link.css", status: 404 },
  {
    name: "HEAD for a file",
    path: "/app.css",
    request: { method: "HEAD" },
    status: 200,
    headers: { "content-length": "20" },
    body: "",
  },
  {
    name: "another method for a file",
    path: "/app.css",
    request: { method: "POST", body: "x" },
    status: 405,
    headers: { allow: "GET, HEAD" },
  },
  {
    name: "a file that the client has",
    path: "/app.css",
    request: { headers: { "if-none-match": "*" } },
    status: 304,
    headers: { "content-type": null },
    body: "",
  },
];

const BUNDLED: readonly Exchange[] = (await bundlePages()).map(({ name, bytes }) => ({
  name: `the bundled ${name}`,
  path: `/${name.replace(/\/index\.html$/u, "")}`,
  status: 200,
  headers: {
    "content-type": { ".html": HTML, ".css": CSS, ".js": SCRIPT }[path.extname(name)] ?? "",
  },
  body: new TextDecoder().decode(bytes),
}));

const POST = (body: string): RequestInit => ({ method: "POST", body });

const JSON_TYPE = "application/json";

const SETTINGS = {
  name: 'living "room" π',
  level: 255,
  offset: -128,
  port: 65_535,
  delta: -32_768,
  total: 4_294_967_295,
  count: -2_147_483_648,
  ratio: 0.25,
  on: true,
  mode: "manual",
  at: { x: 1 },
};

const MERGED = [
  { a: 1, b: 2, c: 3 },
  { a: 1, b: 1, c: 3 },
  { b: 2, c: 4 },
];

const JSON_EXCHANGES: readonly Exchange[] = [
  {
    name: "a struct without its optional fields",
    path: "/api/json/reading",
    status: 200,
    headers: { "content-type": JSON_TYPE },
    json: {
      ...{ id: 7, temperature: 21.5, broken: null, ok: true, at: { x: -7, y: 70_000 } },
      ...{ mode: "auto", default: 7, ID: 512, "user-id": -7 },
    },
  },
  {
    name: "a struct with its optional fields",
    path: "/api/json/reading?note=a%0Ab",
    status: 200,
    json: {
      ...{ id: 7, temperature: 21.5, broken: null, ok: true, at: { x: -7, y: 70_000 } },
      ...{ mode: "manual", default: 7, ID: 512, "user-id": -7, note: "a\nb", limit: 300 },
    },
  },
  {
    name: "a variant with a status and a header",
    path: "/api/json/shape/circle",
    status: 203,
    headers: { "content-type": JSON_TYPE, "x-kind": "circle" },
    json: { params: { kind: "circle" }, shape: { kind: "circle", radius: 4 } },
  },
  {
    name: "a variant with a struct in it",
    path: "/api/json/shape/box",
    status: 203,
    json: { params: { kind: "box" }, shape: { kind: "box", size: { width: 2, height: 3 } } },
  },
  {
    name: "a variant without fields",
    path: "/api/json/shape/x",
    status: 203,
    json: { params: { kind: "x" }, shape: { kind: "none" } },
  },
  {
    name: "an object that is written in the call",
    path: "/api/json/inline/4?name=J%C3%B6rg",
    status: 200,
    json: {
      ...{ id: "4", msg: 'hi "Jörg" #3', sum: "a4", xs: [1, -2, 3, 2.5] },
      ...{ rows: [[1, 2], [], ["r4", null, true]], name: "Jörg", first: "Jörg", gone: [null] },
      nothing: null,
    },
  },
  {
    name: "an object whose missing values are left out",
    path: "/api/json/inline/5",
    status: 200,
    json: {
      ...{ id: "5", msg: 'hi "you" #3', sum: "a5", xs: [1, -2, 3, 2.5] },
      ...{ rows: [[1, 2], [], ["r5", null, true]], first: null, gone: [null] },
      nothing: null,
    },
  },
  ...[
    { query: "", choice: [] },
    { query: "?name=x", choice: { some: "x" } },
  ].map(({ query, choice }) => ({
    name: `an object with arrays and objects "${query}"`,
    path: `/api/json/inline/6${query}`,
    request: { method: "PUT" },
    status: 200,
    json: {
      ...{ list: [20, 30, 40], doubled: [6, 10, 16], all: [0, 3, 5, 8, 9], joined: "3/5/8" },
      ...{ limits: { low: 1, high: { value: 9, unit: "C" } }, choice },
      ...{ state: { samples: [4, 5, 6], on: false }, merged: MERGED },
    },
  })),
  { name: "null", path: "/api/json/value/null", status: 200, body: "null" },
  { name: "an empty array", path: "/api/json/value/x", status: 200, body: "[]" },
  {
    name: "a text of the request",
    path: "/api/json/value/path",
    status: 200,
    json: "/api/json/value/path",
  },
  {
    name: "a constant text with a type of its own",
    path: "/api/json/value/text",
    status: 200,
    headers: { "content-type": "text/x-json" },
    json: 'π "quoted"\n',
  },
  {
    name: "JSON that fills its buffer",
    path: "/api/json/long",
    request: { headers: { "x-long": "x".repeat(256 - '{"text":"!"}'.length) } },
    status: 200,
    json: { text: `${"x".repeat(256 - '{"text":"!"}'.length)}!` },
  },
  {
    name: "JSON that is larger than its buffer",
    path: "/api/json/long",
    request: { headers: { "x-long": "x".repeat(257 - '{"text":"!"}'.length) } },
    status: 500,
  },
  {
    name: "JSON whose escapes do not fit",
    path: "/api/json/long",
    request: { headers: { "x-long": '"'.repeat(200) } },
    status: 500,
  },
  {
    name: "JSON that is almost only escapes",
    path: "/api/json/long",
    request: { headers: { "x-long": '"\\'.repeat(60) } },
    status: 200,
    json: { text: `${'"\\'.repeat(60)}!` },
  },
  {
    name: "control characters",
    path: "/api/json/long",
    request: POST("\u0001\t\u001f/\u007f"),
    status: 200,
    json: ["\u0001\t\u001f/\u007f"],
  },
  {
    name: "a struct from the client",
    path: "/api/json/settings",
    request: POST(JSON.stringify(SETTINGS)),
    status: 200,
    json: { settings: SETTINGS, bytes: 15 },
  },
  {
    name: "a struct from the client with its optional fields",
    path: "/api/json/settings",
    request: POST(
      JSON.stringify({ ...SETTINGS, at: { y: 2, x: 1 }, note: "", ID: 0, default: "no" }),
    ),
    status: 200,
    json: {
      settings: { ...SETTINGS, at: { x: 1, y: 2 }, note: "", ID: 0, default: "no" },
      bytes: 15,
    },
  },
  {
    name: "a variant from the client whose tag comes last",
    path: "/api/json/command",
    request: POST('{"to": {"y": 2, "x": 1}, "fast": true, "type": "move"}'),
    status: 200,
    json: {
      command: { type: "move", to: { x: 1, y: 2 }, fast: true },
      target: { x: 1, y: 2, fast: true },
    },
  },
  {
    name: "a variant from the client with a text",
    path: "/api/json/command",
    request: POST(String.raw`{"type":"say","text":"\u00e4\ud83d\ude00\n"}`),
    status: 200,
    json: { command: { type: "say", text: "ä😀\n" }, target: { x: 0, y: 0, fast: false } },
  },
  {
    name: "a variant from the client without fields",
    path: "/api/json/command",
    request: POST('{"type":"wait"}'),
    status: 200,
    json: { command: { type: "wait" }, target: { x: 0, y: 0, fast: false } },
  },
  {
    name: "a number from the client",
    path: "/api/json/command",
    request: { method: "PUT", body: " 42 " },
    status: 200,
    body: "42",
  },
  {
    name: "values that can be missing",
    path: "/api/json/optional",
    status: 200,
    json: {
      ...{ default: 3, default_: 4, n: 1, own: { n: 1, pos: { x: 5 } }, pos: { x: 5 } },
      ...{
        isGone: true,
        gone: { n: 1 },
        merged: { a: 1, b: 4 },
        listed: [0, "hi-/api/json/optional"],
      },
    },
  },
  {
    name: "values that can be missing, but are there",
    path: "/api/json/optional?n=1",
    status: 200,
    json: {
      ...{ default: 3, default_: 4, n: 3, own: { n: 1, pos: { x: 5 } }, pos: { x: 5 } },
      ...{
        isGone: true,
        gone: { n: 1 },
        merged: { a: 3, b: 4 },
        listed: [0, "hi-/api/json/optional"],
      },
    },
  },
  ...[
    { kind: 2.5, y: 7 },
    { kind: 1, x: 7 },
  ].map((ratio) => ({
    name: `a variant with the tag ${ratio.kind}`,
    path: "/api/json/ratio",
    request: POST(JSON.stringify(ratio)),
    status: 200,
    json: ratio,
  })),
  ...["", "{", '{"name": }', `${JSON.stringify(SETTINGS)}]`].map((body) => ({
    name: `the invalid JSON "${body.slice(0, 10)}"`,
    path: "/api/json/settings",
    request: POST(body),
    status: 400,
    json: { error: "invalid_json" },
  })),
];

function settings(name: string, changes: object, error?: string): Exchange {
  return {
    name,
    path: "/api/json/settings",
    request: POST(JSON.stringify({ ...SETTINGS, ...changes })),
    ...(error === undefined
      ? { status: 200, json: { settings: SETTINGS, bytes: 15 } }
      : { status: 400, json: { error } }),
  };
}

function command(body: string, error: string): Exchange {
  return {
    name: `the command ${body}`,
    path: "/api/json/command",
    request: POST(body),
    status: 400,
    json: error,
  };
}

/** The simulator only checks the syntax. */
const STRICT: readonly Exchange[] = [
  settings("keys that the type does not have", {
    nam: 1,
    name_: [{ deep: [1, { name: 2 }] }],
    ["x".repeat(300)]: "y".repeat(300),
  }),
  settings("a missing field", { level: undefined }, "missing_field"),
  settings("a missing field in a struct inside", { at: { y: 1 } }, "missing_field"),
  settings("null for a field", { level: null }, "type_mismatch"),
  settings("null for an optional field", { note: null }, "type_mismatch"),
  settings("a text for a number", { level: "1" }, "type_mismatch"),
  settings("a fraction for an integer", { count: 1.5 }, "type_mismatch"),
  settings("a u8 that is too large", { level: 256 }, "type_mismatch"),
  settings("a u8 that is negative", { level: -1 }, "type_mismatch"),
  settings("an i8 that is too small", { offset: -129 }, "type_mismatch"),
  settings("a u16 that is too large", { port: 65_536 }, "type_mismatch"),
  settings("an i16 that is too large", { delta: 32_768 }, "type_mismatch"),
  settings("a u32 that is too large", { total: 4_294_967_296 }, "type_mismatch"),
  settings("a text that is none of the literals", { mode: "aut" }, "type_mismatch"),
  settings("a text that is longer than all literals", { mode: "x".repeat(400) }, "type_mismatch"),
  settings("a text that is too long for the device", { name: "x".repeat(520) }, "buffer_overflow"),
  {
    name: "the last of several values for a key",
    path: "/api/json/settings",
    request: POST(`{"at":{"x":9,"y":9},"name":"x","level":1,${JSON.stringify(SETTINGS).slice(1)}`),
    status: 200,
    json: { settings: SETTINGS, bytes: 15 },
  },
  command('{"type":"say"}', "missing_field"),
  command('{"text":"x"}', "missing_field"),
  command('{"type":"jump","text":"x"}', "type_mismatch"),
  command('{"type":1}', "type_mismatch"),
  command("[]", "type_mismatch"),
  command('{"type":"stop"} x', "invalid_json"),
  {
    name: "a number that is too large for its type",
    path: "/api/json/command",
    request: { method: "PUT", body: "256" },
    status: 400,
    body: "type_mismatch",
  },
  {
    name: "a tag that is none of the numbers",
    path: "/api/json/ratio",
    request: POST('{"kind":2,"y":7}'),
    status: 400,
    json: "type_mismatch",
  },
];

const EVENTS = "text/event-stream";
const FULL = "é".repeat(128);

/** Fills the 255 bytes for headers, next to `Cache-Control: no-cache`. */
const LONGEST_FILL = 255 - "Cache-Control: no-cache\r\nx-fill: \r\n".length;

function events(...frames: readonly (readonly string[])[]): string {
  return frames.map((lines) => `${lines.join("\n")}\n\n`).join("");
}

function pieces(size: number, outcome: string): Exchange {
  const text = "x".repeat(size);
  return {
    name: `pieces of ${size} and ${size + 1} bytes`,
    path: "/api/stream/fit",
    request: POST(text),
    status: 200,
    headers: { "content-type": null },
    body: `${size > 256 ? "" : text}${size + 1 > 256 ? "" : `${text}!`}|${outcome}`,
  };
}

const STREAM_EXCHANGES: readonly Exchange[] = [
  {
    name: "a stream that captures what a sync route knows",
    path: "/api/stream/ann?mark=%2B",
    status: 203,
    headers: { "content-type": null, "x-name": "ann", "cache-control": null },
    body: "ann 3+\nann 5+\n/api/stream/ann true 8 true",
  },
  {
    name: "a stream that captures the parameters of an async route",
    path: "/api/stream/ann",
    request: { method: "PUT" },
    status: 200,
    body: "ann",
  },
  {
    name: "a stream from an async route",
    path: "/api/stream/late?name=eve",
    status: 200,
    headers: { "content-type": "text/x-late" },
    body: "/api/stream/late eve3 eve4",
  },
  {
    name: "a text from a route that can also stream",
    path: "/api/stream/late",
    status: 400,
    headers: { "content-type": TEXT, "content-length": "18" },
    body: "nobody is too long",
  },
  {
    name: "a stream from a named function",
    path: "/api/stream/named",
    status: 200,
    body: "3,2,1,done",
  },
  {
    name: "a stream from an object",
    path: "/api/stream/named",
    request: POST(""),
    status: 201,
    body: "2,1,",
  },
  {
    name: "a stream from a helper",
    path: "/api/stream/named",
    request: { method: "PUT", body: "four" },
    status: 202,
    body: "4,3,2,1,",
  },
  {
    name: "a stream without a piece",
    path: "/api/stream/named",
    request: { method: "PUT" },
    status: 200,
    body: "",
  },
  {
    name: "a stream whose writes are returned with texts that they wait for",
    path: "/api/stream/awaited",
    status: 200,
    body: "word;word|true true",
  },
  pieces(255, "sent sent"),
  pieces(256, "sent buffer_overflow"),
  pieces(257, "buffer_overflow buffer_overflow"),
  {
    name: "a piece in UTF-8 that just fits",
    path: "/api/stream/fit",
    request: POST(FULL),
    status: 200,
    body: `${FULL}|sent buffer_overflow`,
  },
  {
    name: "events with every field, lines and errors",
    path: "/api/events/all",
    status: 200,
    headers: { "content-type": EVENTS, "cache-control": "no-cache" },
    body: events(
      [
        "event: begin",
        "id: 1",
        "retry: 3000",
        "data: one",
        "data: two",
        "data: three",
        "data: four",
        "data: ",
      ],
      ["id: 15", "data: at /api/events/all", "data: GET"],
      ["data: "],
      ["data: io_error io_error"],
    ),
  },
  {
    name: "events that replace a header",
    path: "/api/events/fit?event=%C3%A4&id=9",
    request: POST("a\r\n\nπ"),
    status: 200,
    headers: { "content-type": EVENTS, "cache-control": "no-store", "x-id": "9" },
    body: events(
      ["event: ä", "id: 9", "data: a", "data: ", "data: π"],
      ["retry: 7", "data: a", "data: ", "data: π"],
      ["event: named", "retry: 7", "data: a", "data: ", "data: π"],
      ["data: sent sent sent"],
    ),
  },
  {
    name: "events that are too long",
    path: "/api/events/fit?id=9",
    request: POST(`${"x".repeat(120)}\n${"y".repeat(112)}`),
    status: 200,
    headers: { "x-id": "9" },
    body: events(
      ["retry: 7", `data: ${"x".repeat(120)}`, `data: ${"y".repeat(112)}`],
      ["data: buffer_overflow sent buffer_overflow"],
    ),
  },
  {
    name: "events that are one of several variants",
    path: "/api/events/union",
    status: 200,
    body: events(
      ["event: retry", "retry: 3000000000", "data: later"],
      ["event: msg", "id: 7", "data: now"],
    ),
  },
  ...[150, LONGEST_FILL].map((size): Exchange => ({
    name: `events behind a header with ${size} bytes`,
    path: "/api/events/head",
    request: POST("h".repeat(size)),
    status: 431,
    headers: { "content-type": EVENTS, "x-fill": "h".repeat(size) },
    body: events(["data: sent"]),
  })),
  ...[
    { end: "%0A", error: "io_error" },
    { end: "a", error: "buffer_overflow" },
  ].map(({ end, error }): Exchange => ({
    name: `an event whose name is cut off before ${end}`,
    path: `/api/events/fit?event=${"a".repeat(250)}${end}`,
    request: POST("x"),
    status: 200,
    body: events(
      ["retry: 7", "data: x"],
      ["event: named", "retry: 7", "data: x"],
      [`data: ${error} sent sent`],
    ),
  })),
  ...[248, 249].map((size): Exchange => ({
    name: `an event with ${size} bytes of data`,
    path: "/api/events/fit",
    request: { method: "PUT", body: "z".repeat(size) },
    status: 201,
    headers: { "content-type": EVENTS, "cache-control": "no-cache", "x-size": `${size}` },
    body: events(...(size > 248 ? [] : [[`data: ${"z".repeat(size)}`]]), [`data: ${size === 248}`]),
  })),
  {
    name: "an event whose lines do not fit",
    path: "/api/events/fit",
    request: { method: "PUT", body: "\n".repeat(36) },
    status: 201,
    body: events(["data: false"]),
  },
];

const ENTRIES = [
  { name: "ann", levels: [1, 2], at: { x: 3 }, tags: ["a", "b"] },
  { name: "bob", levels: [] },
];

const KEPT = ENTRIES.map((entry) => ({ ...entry, levels: [...entry.levels, 9] }));

const LISTS: readonly Exchange[] = [
  {
    name: "arrays from the client",
    path: "/api/json/list",
    request: POST(JSON.stringify(ENTRIES)),
    status: 200,
    json: { kept: KEPT, count: 2, note: "bob" },
  },
  {
    name: "an array of a named object, as it is now",
    path: "/api/json/config",
    status: 200,
    json: { cfg: { deep: { levels: [9, 2] }, n: 3 }, text: "hi-/api/json/config", joined: "1-2" },
  },
];

const STRICT_LISTS: readonly Exchange[] = [
  ...[
    ['[{"name":"x","levels":[1,2],"tags":["a"]},{"name":"y","levels":[1,"2"]}]', "type_mismatch"],
    ['[{"name":"x","levels":[1]},{"name":"y"}]', "missing_field"],
    ['[{"levels":[1],"levels":[2],"name":"x","name":"y","tags":["a"],"tags":["b"', "invalid_json"],
    [String.raw`[{"name":"x","levels":[1]},{"name":"a\u0000b","levels":[]}]`, "invalid_json"],
  ].map(([body = "", error]) => ({
    name: `arrays with ${error}`,
    path: "/api/json/list",
    request: POST(body),
    status: 400,
    json: { error, kept: KEPT },
  })),
  {
    name: "the last of several arrays for a key",
    path: "/api/json/list",
    request: POST('[{"levels":[1],"levels":[2],"name":"x","name":"y","tags":["a"],"tags":["b"]}]'),
    status: 200,
    json: { kept: [{ name: "y", levels: [2, 9], tags: ["b"] }], count: 1, note: "y" },
  },
];

const NOTES: readonly Exchange[] = [
  {
    name: "a note",
    path: "/api/notes/ann",
    request: { method: "PUT", body: "hyvää päivää" },
    status: 201,
    body: "ann: hyvää päivää",
  },
  {
    name: "another note",
    path: "/api/notes/b%20b",
    request: { method: "PUT", body: "moi" },
    status: 201,
    body: "b b: moi",
  },
  { name: "the kept notes", path: "/api/notes/x?q=1", status: 200, body: "first,ann,b b moi 3 1" },
];

const ROOT = path.join(import.meta.dir, "../..");
const LOG_TIMEOUT_MS = 3000;
const HAL = ["posix_net.c", "posix_wifi.c"].map((name) => path.join(import.meta.dir, name));

async function createProject(files: Files): Promise<string> {
  const projectRoot = await mkdtemp(path.join(import.meta.dir, "project-"));
  await Promise.all(
    Object.entries(files).map(async ([name, text]) =>
      Bun.write(path.join(projectRoot, name), text),
    ),
  );
  return projectRoot;
}

async function simulate(projectRoot: string): Promise<Server> {
  const logs: string[] = [];
  const sim = await Simulator.start({
    projectRoot,
    httpPort: 0,
    onMessage: (message) => {
      if (message.type === "uart_log") {
        logs.push(message.message.trimEnd());
      }
    },
  });
  return { logs, stop: async () => sim.stop() };
}

const liveChildren = new Set<ReturnType<typeof Bun.spawn>>();
process.once("exit", () => {
  for (const child of liveChildren) {
    child.kill("SIGKILL");
  }
});

async function runC11(projectRoot: string, sources: readonly string[] = []): Promise<Server> {
  const result = await build({ projectRoot, target: "host", hostHalSources: HAL });
  if (!result.ok) {
    throw new Error(result.message);
  }
  const outDir = path.join(projectRoot, "build/picow");
  const binary = path.join(outDir, "server");
  const compiler = Bun.spawnSync(
    [
      ...["cc", "-std=c11", "-O1", "-g", "-Wall", "-Wextra", "-Werror", "-Wno-unused-function"],
      ...["-fsanitize=address,undefined", "-fno-sanitize-recover=all"],
      ...["include", "rt", "http"].map((name) => `-Iruntime/${name}`),
      ...["-DPANIO_USE_WIFI=1", "-DPANIO_USE_HTTP=1", "-DPANIO_CORES=2"],
      ...["rt/panio_rt.c", "rt/panio_heap.c", "http/panio_http.c", "http/panio_json.c"].map(
        (name) => `runtime/${name}`,
      ),
      ...[...HAL, ...sources, path.join(outDir, "app.c"), "-pthread", "-lm", "-o", binary],
    ],
    { cwd: ROOT },
  );
  expect(compiler.stderr.toString()).toBe("");
  const child = Bun.spawn([binary], { stderr: "pipe" });
  liveChildren.add(child);
  const logs: string[] = [];
  void collect(child.stderr, logs);
  let stopped: Promise<number> | null = null;
  const stop = async () => {
    if (!stopped) {
      child.kill();
      stopped = child.exited;
    }
    const code = await stopped;
    liveChildren.delete(child);
    return code;
  };
  return { logs, stop };
}

async function collect(stream: ReadableStream<Uint8Array>, logs: string[]): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/u);
    rest = lines.pop() ?? "";
    logs.push(...lines);
  }
}

async function logged({ logs }: Server, pattern: RegExp, count = 1): Promise<string[]> {
  const deadline = performance.now() + LOG_TIMEOUT_MS;
  let found: string[] = [];
  while (found.length < count) {
    if (performance.now() > deadline) {
      throw new Error(`no ${pattern} in the log:\n${logs.join("\n")}`);
    }
    await Bun.sleep(2);
    found = logs.filter((line) => pattern.test(line));
  }
  return found;
}

/** Where the server listens after it has started for the given number of times. */
async function serverUrl(server: Server, starts: number): Promise<string> {
  const line = (await logged(server, /^port /u, starts)).at(-1);
  return `http://127.0.0.1:${line?.slice("port ".length)}`;
}

/** With a heap, the firmware logs the parts of a template on lines of their own. */
const LIVE_ENDS = /^(?:live )?closed$/u;

/** Opens a stream as soon as there is a connection for it, and returns how to leave it. */
async function openLive(url: string, target = "/api/events/live"): Promise<() => void> {
  const client = new AbortController();
  const deadline = performance.now() + LOG_TIMEOUT_MS;
  let response = await fetch(`${url}${target}`, { signal: client.signal });
  while (response.status === 503 && performance.now() < deadline) {
    await Bun.sleep(2);
    response = await fetch(`${url}${target}`, { signal: client.signal });
  }
  expect(response.status).toBe(200);
  await response.body?.getReader().read();
  return () => client.abort();
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

test("the pages of the project are bundled", () => {
  const paths = BUNDLED.map(({ path: target }) => target);
  expect(paths.toSorted()).toEqual(["/panel", "/panel/index.css", "/panel/index.js"]);
});

/** The simulator listens without a link and answers with 503; the firmware does not start. */
describe.each([
  {
    name: "hal-sim",
    start: simulate,
    early: "started",
    files: FILES,
    exchanges: [...EXCHANGES, ...BUNDLED, ...JSON_EXCHANGES, ...STREAM_EXCHANGES],
  },
  {
    name: "C11",
    start: runC11,
    early: "no_wifi",
    files: FILES,
    exchanges: [...EXCHANGES, ...BUNDLED, ...JSON_EXCHANGES, ...STREAM_EXCHANGES, ...STRICT],
  },
  {
    name: "hal-sim that keeps texts",
    start: simulate,
    early: "started",
    files: HEAP_FILES,
    exchanges: [
      ...EXCHANGES,
      ...BUNDLED,
      ...JSON_EXCHANGES,
      ...STREAM_EXCHANGES,
      ...NOTES,
      ...LISTS,
    ],
  },
  {
    name: "C11 with a heap",
    start: runC11,
    early: "no_wifi",
    files: HEAP_FILES,
    exchanges: [
      ...[...EXCHANGES, ...BUNDLED, ...JSON_EXCHANGES, ...STREAM_EXCHANGES, ...STRICT],
      ...[...NOTES, ...LISTS, ...STRICT_LISTS],
    ],
  },
])("$name", ({ start, early, files, exchanges }) => {
  let projectRoot: string;
  let server: Server;
  let url: string;

  beforeAll(async () => {
    projectRoot = await createProject(files);
    await symlink("app.css", path.join(projectRoot, "src/web/public/link.css"));
    server = await start(projectRoot);
    url = await serverUrl(server, 1);
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    if (projectRoot) {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  test.each(exchanges)("$name", async (exchange) => {
    const { path: target, request, status, headers = {}, body, json } = exchange;
    const response = await fetch(`${url}${target}`, { redirect: "manual", ...request });
    const text = await response.text();
    const names = Object.keys(headers);
    expect({
      status: response.status,
      headers: Object.fromEntries(names.map((name) => [name, response.headers.get(name)])),
      body: body === undefined ? undefined : text,
      json: json === undefined ? undefined : parsed(text),
    }).toEqual({ status, headers, body, json });
  });

  test("a file is sent again only when its tag is another one", async () => {
    const page = await fetch(url);
    await page.text();
    const etag = page.headers.get("etag") ?? "";
    expect(etag).not.toBe("");
    const statuses: Record<string, number> = {};
    for (const tag of [etag, `W/${etag}`, `"other", ${etag}`, '"other"']) {
      const reply = await fetch(url, { headers: { "if-none-match": tag } });
      expect(reply.headers.get("etag")).toBe(etag);
      await reply.text();
      statuses[tag.replace(etag, "same")] = reply.status;
    }
    expect(statuses).toEqual({ same: 304, "W/same": 304, '"other", same': 304, '"other"': 200 });
  });

  test("async handlers wait next to each other", async () => {
    const begin = performance.now();
    const names = ["ann", "bob", "cat"];
    const replies = await Promise.all(
      names.map(async (name) => (await fetch(`${url}/api/async-wait?name=${name}`)).text()),
    );
    expect(replies).toEqual(names.map((name) => `waited ${name} at /api/async-wait`));
    expect(performance.now() - begin).toBeLessThan(300);
  });

  /** With a heap, the firmware logs every string in a template on a line of its own. */
  test.skipIf(files === HEAP_FILES)("starts once there is an access point, and logs lines", () => {
    expect(server.logs.slice(0, 4)).toEqual([
      `early ${early}`,
      "ap panio-setup 192.168.4.1 6 true",
      "twice already_running",
      "running true",
    ]);
    expect(server.logs).toContain("waiting ann on /api/async-wait");
  });

  test("redirects that wait next to each other keep their own locations", async () => {
    const methods = ["GET", "POST", "GET"];
    const replies = await Promise.all(
      methods.map(async (method) => fetch(`${url}/api/moved`, { method, redirect: "manual" })),
    );
    expect(replies.map(({ headers }) => headers.get("location"))).toEqual([
      "/api/ping",
      "/api/user/7?mark=307",
      "/api/ping",
    ]);
  });

  test("logs an empty text as an empty line", async () => {
    await (await fetch(`${url}/api/log`, { method: "POST" })).text();
    await logged(server, /^log ends$/u);
    const begin = server.logs.indexOf("log begins");
    expect(server.logs.slice(begin, begin + 3)).toEqual(["log begins", "", "log ends"]);
  });

  test("streams next to each other keep their own values", async () => {
    const names = ["ann", "bob"];
    const replies = await Promise.all(
      names.map(async (name) => (await fetch(`${url}/api/stream/${name}`)).text()),
    );
    expect(replies).toEqual([
      "ann 3-\nann 5-\n/api/stream/ann true 8 true",
      "bob 3-\n/api/stream/bob true 3 true",
    ]);
  });

  test("HEAD gets the headers of a stream, whose function does not run", async () => {
    const stream = await fetch(`${url}/api/stream/headless`, { method: "HEAD" });
    expect([stream.status, stream.headers.get("x-name")]).toEqual([203, "headless"]);
    const sse = await fetch(`${url}/api/events/all`, { method: "HEAD" });
    const names = ["content-type", "cache-control"];
    expect(names.map((name) => sse.headers.get(name))).toEqual([EVENTS, "no-cache"]);
    await (await fetch(`${url}/api/stream/last`)).text();
    await logged(server, /^streaming last$|^last$/u);
    expect(server.logs.filter((line) => line.includes("headless"))).toEqual([]);
  });

  test("streams leave the last connection to other requests, and give theirs back", async () => {
    const ended = server.logs.filter((line) => LIVE_ENDS.test(line)).length;
    const leaveFirst = await openLive(url);
    const leaveSecond = await openLive(url);
    const refused = await fetch(`${url}/api/events/live`);
    expect(refused.status).toBe(503);
    const head = await fetch(`${url}/api/events/live`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await (await fetch(`${url}/api/ping`)).text()).toBe("pong");
    leaveFirst();
    await logged(server, LIVE_ENDS, ended + 1);
    const leaveThird = await openLive(url);
    expect((await fetch(`${url}/api/stream/named`)).status).toBe(503);
    leaveSecond();
    leaveThird();
    await logged(server, LIVE_ENDS, ended + 3);
  });

  test("a loop that only sends empty pieces lets others run, and ends with its client", async () => {
    const leave = await openLive(url, "/api/events/busy");
    expect(await (await fetch(`${url}/api/ping`)).text()).toBe("pong");
    leave();
    await logged(server, /^(?:busy )?true$/u);
  });

  test("a server that was stopped drops its connections and starts again", async () => {
    const ended = server.logs.filter((line) => LIVE_ENDS.test(line)).length;
    await openLive(url);
    const dropped = Promise.allSettled([fetch(`${url}/api/async-wait?name=dan`)]);
    await logged(server, /^dan$/u);
    const { status } = await fetch(`${url}/api/restart`, { method: "POST" });
    expect(status).toBe(202);
    expect((await dropped).map((result) => result.status)).toEqual(["rejected"]);
    await logged(server, LIVE_ENDS, ended + 1);
    url = await serverUrl(server, 2);
    expect(await logged(server, /^stopped/u)).toEqual(["stopped false 0"]);
    const replies = Array.from({ length: 3 }, async () => (await fetch(`${url}/api/ping`)).text());
    expect(await Promise.all(replies)).toEqual(["pong", "pong", "pong"]);
    const leaves = [await openLive(url), await openLive(url)];
    for (const leave of leaves) {
      leave();
    }
  });
});

/** Ends the process with 1 if something is still on the heap. */
const HEAP_PROBE = `#include <signal.h>
#include <unistd.h>
#include "panio_heap.h"
static void stop(int number) {
  (void)number;
  _exit(panio_heap_used() == 0 ? 0 : 1);
}
__attribute__((constructor)) static void watch(void) { signal(SIGTERM, stop); }
`;

test.each(["req.path", "wrap(req).text"])(
  "a heap that only holds a copy of %s keeps it, and gives it back",
  async (text) => {
    const projectRoot = await createProject({
      "panio.config.ts": HEAP_FILES["panio.config.ts"] ?? "",
      "src/main.ts": `import { board } from "@0xp/panio/board";
        import { HttpServer, Program, Wifi, log } from "@0xp/panio/std";
        const server = new HttpServer(board.wifi, { port: 0 });
        const wifi = new Wifi(board.wifi);
        export const program = new Program(board, {
          devices: { server, wifi },
          state: { note: "none" },
        });
        program.spawn(async () => {
          await wifi.startAp("keeper");
          await server.start();
          log(\`port \${server.port()}\`);
        });`,
      "src/api/keep/[name].ts": `${HTTP}
        import { program } from "../../main.ts";
        function wrap(req: Request) { return { size: 1, text: req.path }; }
        export function PUT(req: Request) {
          program.state.note = ${text};
          return Response.text(wrap(req).text);
        }
        export const GET = () => Response.text(program.state.note);
        export function DELETE() {
          program.state.note = "none";
          return Response.text(program.state.note);
        }`,
      "probe.c": HEAP_PROBE,
    });
    const server = await runC11(projectRoot, [path.join(projectRoot, "probe.c")]);
    try {
      const url = await serverUrl(server, 1);
      const replies: string[] = [];
      for (const method of ["PUT", "GET", "DELETE"]) {
        const name = method === "PUT" ? "first" : "x".repeat(40);
        replies.push(await (await fetch(`${url}/api/keep/${name}`, { method })).text());
      }
      expect(replies).toEqual(["/api/keep/first", "/api/keep/first", "none"]);
      expect(await server.stop()).toBe(0);
    } finally {
      await server.stop();
      await rm(projectRoot, { recursive: true, force: true });
    }
  },
  60_000,
);

test("a text that starts with a NUL is given back after something is added to it", async () => {
  const projectRoot = await createProject({
    "panio.config.ts": HEAP_FILES["panio.config.ts"] ?? "",
    "src/main.ts": `import { board } from "@0xp/panio/board";
      import { HttpServer, Program, Wifi, log } from "@0xp/panio/std";
      const server = new HttpServer(board.wifi, { port: 0 });
      const wifi = new Wifi(board.wifi);
      export const program = new Program(board, { devices: { server, wifi } });
      program.spawn(async () => {
        await wifi.startAp("keeper");
        await server.start();
        log(\`port \${server.port()}\`);
      });`,
    "src/api/add.ts": `${HTTP}
      export function POST(req: Request) {
        let text: string = req.text();
        text += "";
        return Response.text(text);
      }`,
    "probe.c": HEAP_PROBE,
  });
  const server = await runC11(projectRoot, [path.join(projectRoot, "probe.c")]);
  try {
    const url = await serverUrl(server, 1);
    const { status } = await fetch(`${url}/api/add`, { method: "POST", body: "\0text" });
    expect(status).toBe(200);
    expect(await server.stop()).toBe(0);
  } finally {
    await server.stop();
    await rm(projectRoot, { recursive: true, force: true });
  }
}, 60_000);

test("a heap that only holds what clients send gives it back, also when that does not fit", async () => {
  const projectRoot = await createProject({
    "panio.config.ts": `import { defineConfig } from "@0xp/panio";
      export default defineConfig({ board: "picow", memory: { heap: 1024 } });`,
    "src/main.ts": `import { board } from "@0xp/panio/board";
      import { HttpServer, Program, Wifi, log } from "@0xp/panio/std";
      const server = new HttpServer(board.wifi, { port: 0 });
      const wifi = new Wifi(board.wifi);
      export const program = new Program(board, { devices: { server, wifi } });
      program.spawn(async () => {
        await wifi.startAp("keeper");
        await server.start();
        log(\`port \${server.port()}\`);
      });`,
    "src/api/sum.ts": `${HTTP}
      import type { i32 } from "@0xp/panio/hal";
      function total(xs: readonly i32[]) {
        let sum = 0;
        for (const x of xs) sum += x;
        return sum;
      }
      export function POST(req: Request) {
        const rows = req.json<i32[][]>();
        if (!rows.ok) return Response.json(rows.error);
        for (const row of rows.value) row.push(100);
        return Response.json({ sums: rows.value.map((row) => total(row)), rows: rows.value });
      }
      export function PUT(req: Request) {
        const names = req.json<string[]>();
        return Response.json(names.ok ? names.value.length : names.error);
      }`,
    "probe.c": HEAP_PROBE,
  });
  const server = await runC11(projectRoot, [path.join(projectRoot, "probe.c")]);
  try {
    const url = await serverUrl(server, 1);
    const lists = `[${"[1],".repeat(150)}[1]]`;
    const numbers = `[[${"1,".repeat(400)}1]]`;
    const names = JSON.stringify(Array.from({ length: 20 }, () => "x".repeat(30)));
    const bodies = [lists, numbers, "[[1, 2], [], [3]]", "[[1, 2], [3, null]]", "[[1], [2]", "[]"];
    const requests = [
      ...bodies.map(POST),
      { method: "PUT", body: names },
      { method: "PUT", body: '["a"]' },
    ];
    const replies: unknown[] = [];
    for (const request of requests) {
      replies.push(await (await fetch(`${url}/api/sum`, request)).json());
    }
    expect(replies).toEqual([
      "buffer_overflow",
      "buffer_overflow",
      { sums: [103, 100, 103], rows: [[1, 2, 100], [100], [3, 100]] },
      "type_mismatch",
      "invalid_json",
      { sums: [], rows: [] },
      "buffer_overflow",
      1,
    ]);
    expect(await server.stop()).toBe(0);
  } finally {
    await server.stop();
    await rm(projectRoot, { recursive: true, force: true });
  }
}, 60_000);

test("streams give back what they keep on the heap, also when the client leaves", async () => {
  const projectRoot = await createProject({
    "panio.config.ts": HEAP_FILES["panio.config.ts"] ?? "",
    "src/main.ts": `import { board } from "@0xp/panio/board";
      import { HttpServer, Program, Wifi, log } from "@0xp/panio/std";
      const server = new HttpServer(board.wifi, { port: 0, maxConnections: 2, txBufferSize: 256 });
      const wifi = new Wifi(board.wifi);
      export const program = new Program(board, { devices: { server, wifi } });
      program.spawn(async () => {
        await wifi.startAp("keeper");
        await server.start();
        log(\`port \${server.port()}\`);
      });`,
    "src/api/[name].ts": `${HTTP}
      import { log, ms, sleep } from "@0xp/panio/std";
      import type { ChunkWriter, SseEvent } from "@0xp/panio/std/http";
      async function pump(out: ChunkWriter, words: string[], end: string) {
        for (const word of words) await out.write(\`\${word}\${end}\`);
      }
      export function GET(req: Request, { params }: RouteContext<"name">) {
        const greeting = \`hi \${params.name}\`;
        const words = [greeting];
        for (const part of ["a", "b"]) words.push(\`\${part}-\${greeting}\`);
        return Response.stream(async (out) => {
          const kept = \`\${greeting}!\`;
          await pump(out, words, ";");
          const long = \`\${req.text()}\${kept}\`;
          words.push(long);
          const sent = await out.write(long);
          if (!sent.ok) return;
          await out.write(kept);
        }, { headers: { "x-greeting": \`<\${greeting}>\` } });
      }
      export function POST(req: Request, { params }: RouteContext<"name">) {
        const name = \`event-\${params.name}\`;
        return Response.sse(async (events) => {
          const event: SseEvent = { event: name, data: \`\${name} \${req.text()}\`, id: "4" };
          await events.send(event);
          await events.send({ ...event, data: \`\${name}?\` });
          while (params.name === "live") {
            const last = \`\${name}.\`;
            const { ok } = await events.send({ event: name, data: last });
            await sleep(ms(1));
            if (!ok) break;
          }
          log("ends");
        });
      }`,
    "probe.c": HEAP_PROBE,
  });
  const server = await runC11(projectRoot, [path.join(projectRoot, "probe.c")]);
  try {
    const url = await serverUrl(server, 1);
    const stream = await fetch(`${url}/api/ann`);
    expect(stream.headers.get("x-greeting")).toBe("<hi ann>");
    expect(await stream.text()).toBe("hi ann;a-hi ann;b-hi ann;hi ann!hi ann!");
    const long = await fetch(`${url}/api/${"n".repeat(120)}`, { method: "HEAD" });
    expect([long.status, await long.text()]).toEqual([200, ""]);
    const sse = await fetch(`${url}/api/bob`, POST("x\ny"));
    expect(await sse.text()).toBe(
      events(
        ["event: event-bob", "id: 4", "data: event-bob x", "data: y"],
        ["event: event-bob", "id: 4", "data: event-bob?"],
      ),
    );
    const client = new AbortController();
    const live = await fetch(`${url}/api/live`, { ...POST(""), signal: client.signal });
    await live.body?.getReader().read();
    expect((await fetch(`${url}/api/ann`)).status).toBe(503);
    client.abort();
    await logged(server, /^ends$/u, 2);
    expect(await server.stop()).toBe(0);
  } finally {
    await server.stop();
    await rm(projectRoot, { recursive: true, force: true });
  }
}, 60_000);

const { boards } = await doctor({ projectRoot: ROOT, boards: ["esp32-c6"] });

test.skipIf(boards.some(({ ready }) => !ready))(
  "the firmware for an ESP32-C6 has the server, JSON and streams, but no heap and no WebSocket",
  async () => {
    const projectRoot = await createProject(FILES);
    const result = await build({ projectRoot, board: "esp32-c6" });
    const { firmware } = result.ok ? result : { firmware: undefined };
    const { elfPath = "", flashBytes = 0, sramBytes = 0 } = firmware ?? {};
    const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
    await rm(projectRoot, { recursive: true });
    console.log(`esp32-c6: flash ${flashBytes} B, sram ${sramBytes} B`);
    const wanted = [
      ...["panio_http_match_route", "panio_json_write_key", "panio_json_finish"],
      ...["panio_http_chunk_write", "panio_http_chunk_end"],
    ];
    const symbols = [...wanted, "panio_heap", "panio_ws"];
    expect(symbols.filter((symbol) => elf.includes(symbol))).toEqual(wanted);
  },
  120_000,
);
