import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { build, doctor } from "@0xp/panio";
import { startSimProject } from "@0xp/panio/hal-sim";

const HTTP = `import { Response, type Request, type RouteContext } from "@0xp/panio/std/http";\n`;
const PAGE = `<!doctype html><title>Panio</title>${"<p>Served from flash</p>".repeat(60)}`;

type Files = Readonly<Record<string, string>>;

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
      state: { visits: 0, restarting: false, note: "none" },
    });

    const { wifi, server } = program.devices;

    program.spawn(async () => {
      const early = await server.start();
      log(\`early \${early.ok ? "started" : early.error}\`);
      const ap = await wifi.startAp("panio-setup", "password", { channel: 6 });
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
  "src/public/index.html": PAGE,
  "src/public/app.css": "body { color: teal }",
  "src/public/sub/index.html": "<h1>Sub</h1>",
};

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
};

interface Server {
  readonly logs: string[];
  readonly stop: () => Promise<unknown>;
}

interface Exchange {
  readonly name: string;
  readonly path: string;
  readonly request?: RequestInit;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string | null>>;
  readonly body?: string;
}

const TEXT = "text/plain; charset=utf-8";
const HTML = "text/html; charset=utf-8";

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
    headers: { "content-type": "text/css; charset=utf-8" },
    body: "body { color: teal }",
  },
  { name: "the page of a directory", path: "/sub", status: 200, body: "<h1>Sub</h1>" },
  { name: "a directory with a slash", path: "/sub/", status: 200, body: "<h1>Sub</h1>" },
  { name: "a file with a slash", path: "/app.css/", status: 404 },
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
  const runner = await startSimProject({
    projectRoot,
    httpPort: 0,
    watch: false,
    onMessage: (message) => {
      if (message.type === "uart_log") {
        logs.push(message.message.trimEnd());
      }
    },
  });
  return { logs, stop: async () => runner.stop() };
}

async function runC11(projectRoot: string): Promise<Server> {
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
      ...["runtime/rt/panio_rt.c", "runtime/rt/panio_heap.c", "runtime/http/panio_http.c", ...HAL],
      ...[path.join(outDir, "app.c"), "-pthread", "-o", binary],
    ],
    { cwd: ROOT },
  );
  expect(compiler.stderr.toString()).toBe("");
  const child = Bun.spawn([binary], { stderr: "pipe" });
  const logs: string[] = [];
  void collect(child.stderr, logs);
  const stop = async () => {
    child.kill();
    await child.exited;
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

/** The simulator listens without a link and answers with 503; the firmware does not start. */
describe.each([
  { name: "hal-sim", start: simulate, early: "started", files: FILES, exchanges: EXCHANGES },
  { name: "C11", start: runC11, early: "no_wifi", files: FILES, exchanges: EXCHANGES },
  {
    name: "hal-sim that keeps texts",
    start: simulate,
    early: "started",
    files: HEAP_FILES,
    exchanges: [...EXCHANGES, ...NOTES],
  },
  {
    name: "C11 with a heap",
    start: runC11,
    early: "no_wifi",
    files: HEAP_FILES,
    exchanges: [...EXCHANGES, ...NOTES],
  },
])("$name", ({ start, early, files, exchanges }) => {
  let projectRoot: string;
  let server: Server;
  let url: string;

  async function logged(pattern: RegExp, count = 1): Promise<string[]> {
    const deadline = performance.now() + LOG_TIMEOUT_MS;
    let found: string[] = [];
    while (found.length < count) {
      if (performance.now() > deadline) {
        throw new Error(`no ${pattern} in the log:\n${server.logs.join("\n")}`);
      }
      await Bun.sleep(2);
      found = server.logs.filter((line) => pattern.test(line));
    }
    return found;
  }

  async function findUrl(starts: number): Promise<string> {
    const line = (await logged(/^port /u, starts)).at(-1);
    return `http://127.0.0.1:${line?.slice("port ".length)}`;
  }

  beforeAll(async () => {
    projectRoot = await createProject(files);
    server = await start(projectRoot);
    url = await findUrl(1);
  }, 60_000);

  afterAll(async () => {
    await rm(projectRoot, { recursive: true });
    await server.stop();
  });

  test.each(exchanges)("$name", async (exchange) => {
    const { path: target, request, status, headers = {}, body } = exchange;
    const response = await fetch(`${url}${target}`, { redirect: "manual", ...request });
    const text = await response.text();
    const names = Object.keys(headers);
    expect({
      status: response.status,
      headers: Object.fromEntries(names.map((name) => [name, response.headers.get(name)])),
      body: body === undefined ? undefined : text,
    }).toEqual({ status, headers, body });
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

  test("a server that was stopped drops its connections and starts again", async () => {
    const pending = ["dan", "eve"].map(async (name) => fetch(`${url}/api/async-wait?name=${name}`));
    const dropped = Promise.allSettled(pending);
    await logged(/^(?:dan|eve)$/u, 2);
    const { status } = await fetch(`${url}/api/restart`, { method: "POST" });
    expect(status).toBe(202);
    expect((await dropped).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    url = await findUrl(2);
    expect(await logged(/^stopped/u)).toEqual(["stopped false 0"]);
    const replies = Array.from({ length: 3 }, async () => (await fetch(`${url}/api/ping`)).text());
    expect(await Promise.all(replies)).toEqual(["pong", "pong", "pong"]);
  });
});

const { boards } = await doctor({ projectRoot: ROOT, boards: ["esp32-c6"] });

test.skipIf(boards.some(({ ready }) => !ready))(
  "the firmware for an ESP32-C6 has the server, but no heap and no WebSocket",
  async () => {
    const projectRoot = await createProject(FILES);
    const result = await build({ projectRoot, board: "esp32-c6" });
    const { firmware } = result.ok ? result : { firmware: undefined };
    const { elfPath = "", flashBytes = 0, sramBytes = 0 } = firmware ?? {};
    const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
    await rm(projectRoot, { recursive: true });
    console.log(`esp32-c6: flash ${flashBytes} B, sram ${sramBytes} B`);
    const symbols = ["panio_http_match_route", "panio_heap", "panio_ws"];
    expect(symbols.filter((symbol) => elf.includes(symbol))).toEqual(["panio_http_match_route"]);
  },
  120_000,
);
