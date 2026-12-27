import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type ServerReply, err, ok } from "@0xp/panio/hal";
import {
  type RunnerMessage,
  type SimRunnerOptions,
  createSimBoard,
  runSimCli,
  startSimProject,
} from "@0xp/panio/hal-sim";

type Files = Readonly<Record<string, string>>;

const CONFIG = `import { defineConfig } from "@0xp/panio";
export default defineConfig({ board: "picow" });
`;

/** Has a station link and an access point. Starts the server before the routes are loaded. */
function serverApp(options = "{}"): string {
  return `import { board } from "@0xp/panio/board";
import { Program, log } from "@0xp/panio/std/core";
import { HttpServer } from "@0xp/panio/std/http";
import { Wifi } from "@0xp/panio/std/wifi";

export const program = new Program(board, {
  state: { count: 7 },
  devices: { wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi, ${options}) },
});
const { wifi, server } = program.devices;
program.spawn(async () => {
  await wifi.connect("home", "secret");
  await wifi.startAp("panio-setup", "password");
});
program.spawn(async () => {
  const started = await server.start();
  log(started.ok ? "started" : started.error);
});
`;
}

const IMPORTS = `import { ms, sleep } from "@0xp/panio/std/core";
import { Response, type Request, type WsSocket } from "@0xp/panio/std/http";
`;

let workDir: string;
const cleanups: (() => Promise<unknown> | void)[] = [];

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(path.join(tmpdir(), "panio-http-")));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

afterAll(async () => {
  await rm(workDir, { recursive: true });
});

async function createProject(files: Files): Promise<string> {
  const root = await mkdtemp(path.join(workDir, "project-"));
  const all = { "panio.config.ts": CONFIG, "src/main.ts": serverApp(), ...files };
  await Promise.all(
    Object.entries(all).map(async ([name, text]) => Bun.write(path.join(root, name), text)),
  );
  return root;
}

async function until(isDone: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await isDone())) {
    await Bun.sleep(2);
  }
}

async function run(files: Files, options: SimRunnerOptions = {}) {
  const projectRoot = await createProject(files);
  const messages: RunnerMessage[] = [];
  const runner = await startSimProject({
    projectRoot,
    httpPort: 0,
    watch: false,
    onMessage: (message) => messages.push(message),
    ...options,
  });
  cleanups.push(async () => runner.stop());
  const httpServer = async () => {
    const snapshot = await runner.snapshot();
    if (snapshot.httpServer === undefined) throw new Error("the server was not started");
    return snapshot.httpServer;
  };
  const { url } = await httpServer();
  if (url === null) throw new Error("the server is not running");
  const errors = () =>
    messages.flatMap((message) => (message.type === "app_error" ? [message.message] : []));
  const untilIdle = async () => until(async () => (await httpServer()).activeConnections === 0);
  return { projectRoot, runner, messages, httpServer, url, errors, untilIdle };
}

function textRoute(text: string): string {
  return `${IMPORTS}export function GET() { return Response.text("${text}"); }\n`;
}

const ECHO = `${IMPORTS}
export async function POST(request: Request) {
  return Response.text(request.text());
}
export function PUT(request: Request) {
  const parsed = request.json<{ name: string }>();
  return parsed.ok ? Response.json(parsed.value, { status: 201 }) : Response.text(parsed.error, { status: 400 });
}
`;

const TICKS = `${IMPORTS}
export function GET() {
  return Response.sse(async (writer) => {
    let id = 0;
    while (writer.isOpen()) {
      await writer.send({ event: "tick", id: String(id), retryMs: 250, data: "a\\nb" });
      id += 1;
      await sleep(ms(5));
    }
  });
}
`;

describe("routes", () => {
  test("are found by file, get the request and share the state of the app", async () => {
    const { url, httpServer, errors } = await run({
      "src/api/user.ts": textRoute("flat"),
      "src/api/team/route.ts": textRoute("folder"),
      "src/api/user/list.ts": textRoute("nested"),
      "src/api/user/[id].ts": `${IMPORTS}
export function GET(request: Request, { params }: { params: { id: string } }) {
  return Response.json({
    id: params.id,
    who: request.query("who"),
    none: request.query("none") ?? null,
    agent: request.header("X-Agent"),
    path: request.path,
    url: request.url,
  });
}
`,
      "src/api/count.ts": `${IMPORTS}import { program } from "../main.ts";
export function GET() { return Response.json(program.state.count); }
`,
      "src/api/_shared.ts": textRoute("shared"),
      "src/api/user.test.ts": textRoute("test"),
      "src/api/helper.ts": "export const limit = 3;\n",
    });
    const read = async (target: string) => (await fetch(url + target)).text();
    expect(await read("/api/user")).toBe("flat");
    expect(await read("/api/team")).toBe("folder");
    expect(await read("/api/user/list")).toBe("nested");
    expect(await read("/api/count")).toBe("7");

    const target = "/api/user/a%2Fb?who=J%C3%B6rg+X";
    const response = await fetch(url + target, { headers: { "x-agent": "bun" } });
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({
      id: "a/b",
      who: "Jörg X",
      none: null,
      agent: "bun",
      path: "/api/user/a%2Fb",
      url: target,
    });

    for (const missing of ["/api/_shared", "/api/user.test", "/api/helper", "/api"]) {
      expect((await fetch(url + missing)).status).toBe(404);
    }
    const { routes, requests, firmwarePort } = await httpServer();
    expect(firmwarePort).toBe(80);
    expect(routes.map((route) => route.path)).toEqual([
      "/api/count",
      "/api/team",
      "/api/user",
      "/api/user/list",
      "/api/user/:id",
    ]);
    expect(requests).toContainEqual(expect.objectContaining({ method: "GET", url: target }));
    expect(errors()).toEqual([]);
  });

  test("read bodies, and answer 405 and HEAD on their own", async () => {
    const { url } = await run({ "src/api/echo.ts": ECHO, "src/api/hello.ts": textRoute("hi") });
    const send = async (method: string, body: string) => fetch(`${url}/api/echo`, { method, body });
    expect(await (await send("POST", "päällä")).text()).toBe("päällä");
    const created = await send("PUT", `{"name":"ada"}`);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ name: "ada" });
    const broken = await send("PUT", "{name}");
    expect([broken.status, await broken.text()]).toEqual([400, "invalid_json"]);

    const wrong = await fetch(`${url}/api/echo`);
    expect([wrong.status, wrong.headers.get("allow")]).toEqual([405, "POST, PUT"]);
    const other = await fetch(`${url}/api/hello`, { method: "DELETE" });
    expect([other.status, other.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
    const head = await fetch(`${url}/api/hello`, { method: "HEAD" });
    expect([head.status, head.headers.get("content-length")]).toEqual([200, "2"]);
    expect(await head.text()).toBe("");
  });

  test("that cannot be served say why", async () => {
    const { url, errors } = await run({
      "src/api/foreign.ts": `export function GET() { return new Response("no import"); }\n`,
      "src/api/throws.ts": `export function GET() { throw new Error("sensor is gone"); }\n`,
      "src/api/broken.ts": "export const = 1;\n",
      "src/api/same.ts": textRoute("first"),
      "src/api/same/route.ts": textRoute("second"),
    });
    const foreign = await fetch(`${url}/api/foreign`);
    expect(foreign.status).toBe(500);
    expect(await foreign.text()).toContain(`import { Response } from "@0xp/panio/std/http"`);
    expect((await fetch(`${url}/api/throws`)).status).toBe(500);
    expect((await fetch(`${url}/api/same`)).status).toBe(200);
    for (const reason of [
      `GET of foreign.ts returned the global Response of the host`,
      "sensor is gone",
      "src/api/broken.ts:1:",
      "already serves /api/same",
    ]) {
      expect(errors().filter((message) => message.includes(reason))).toHaveLength(1);
    }
  });
});

describe("the limits of the board", () => {
  test("503 without a station link and an access point", async () => {
    const { url, runner } = await run({ "src/api/hello.ts": textRoute("hi") });
    const status = async () => (await fetch(`${url}/api/hello`)).status;
    expect(await status()).toBe(200);
    await runner.send({ type: "wifiDrop" });
    const { wifi } = await runner.snapshot();
    expect(wifi).toMatchObject({ connected: false, ap: { ssid: "panio-setup" } });
    expect(await status()).toBe(200);
    await runner.send({ type: "wifiStopAp" });
    expect((await runner.snapshot()).wifi?.ap).toBeUndefined();
    expect(await status()).toBe(503);
  });

  test("413 and 500 beyond the buffers", async () => {
    const { url, errors } = await run({
      "src/main.ts": serverApp("{ rxBufferSize: 512, txBufferSize: 256 }"),
      "src/api/echo.ts": ECHO,
      "src/api/chunk.ts": `${IMPORTS}
export function GET() {
  return Response.stream(async (writer) => {
    const written = await writer.write("x".repeat(257));
    await writer.write(written.ok ? "written" : written.error);
  });
}
`,
    });
    const post = async (length: number) =>
      (await fetch(`${url}/api/echo`, { method: "POST", body: "x".repeat(length) })).status;
    expect(await post(256)).toBe(200);
    expect(await post(257)).toBe(500);
    expect(errors()[0]).toContain("the reply has 257 bytes, but txBufferSize is 256");
    expect(await post(513)).toBe(413);
    expect(await (await fetch(`${url}/api/chunk`)).text()).toBe("buffer_overflow");
  });

  test("503 when connections run out, of which streams leave one", async () => {
    const { url, untilIdle } = await run({
      "src/main.ts": serverApp("{ maxConnections: 2 }"),
      "src/api/ticks.ts": TICKS,
      "src/api/hello.ts": textRoute("hi"),
      "src/api/slow.ts": `${IMPORTS}
export async function GET() {
  await sleep(ms(100));
  return Response.text("slow");
}
`,
    });
    const client = new AbortController();
    const first = await fetch(`${url}/api/ticks`, { signal: client.signal });
    expect(first.status).toBe(200);
    expect((await fetch(`${url}/api/ticks`)).status).toBe(503);
    expect((await fetch(`${url}/api/hello`)).status).toBe(200);
    const slow = fetch(`${url}/api/slow`);
    await until(async () => (await fetch(`${url}/api/hello`)).status === 503);
    expect(await (await slow).text()).toBe("slow");

    client.abort();
    await untilIdle();
    const second = await fetch(`${url}/api/ticks`);
    expect(second.status).toBe(200);
    await second.body?.cancel();
  });
});

describe("static assets", () => {
  test("are served by type and tag below the routes, and follow edits without a restart", async () => {
    const { url, projectRoot, messages } = await run(
      {
        "src/api/hello.ts": textRoute("route"),
        "src/public/index.html": "<h1>one</h1>",
        "src/public/css/app.css": "body {}",
        "src/public/api/hello": "asset",
      },
      { watch: true },
    );
    const index = await fetch(url);
    expect(index.headers.get("content-type")).toStartWith("text/html");
    expect(await index.text()).toBe("<h1>one</h1>");
    const css = await fetch(`${url}/css/app.css`);
    expect(css.headers.get("content-type")).toStartWith("text/css");
    expect(await (await fetch(`${url}/api/hello`)).text()).toBe("route");
    expect((await fetch(url, { method: "POST" })).headers.get("allow")).toBe("GET, HEAD");
    for (const missing of ["/none.js", "/css", "/..%2Fmain.ts", "/%00", "/%"]) {
      expect((await fetch(url + missing)).status).toBe(404);
    }

    const etag = index.headers.get("etag") ?? "";
    const revalidate = async () => fetch(url, { headers: { "if-none-match": `"x", W/${etag}` } });
    const unchanged = await revalidate();
    expect([unchanged.status, await unchanged.text()]).toEqual([304, ""]);
    await Bun.write(path.join(projectRoot, "src/public/index.html"), "<h1>two</h1>");
    expect(await (await revalidate()).text()).toBe("<h1>two</h1>");
    await until(() => messages.some(({ type }) => type === "assets_changed"));
    expect(messages).toContainEqual({ type: "assets_changed", paths: ["/index.html"] });
    expect(messages.map(({ type }) => type)).not.toContain("reloaded");
  });
});

describe("streams", () => {
  test("send chunks while the handler still runs", async () => {
    const { url, untilIdle } = await run({
      "src/api/log.ts": `${IMPORTS}
export function GET() {
  return Response.stream(async (writer) => {
    await writer.write("one");
    await sleep(ms(50));
    await writer.write("two");
  }, { headers: { "Content-Type": "text/plain" } });
}
`,
    });
    const response = await fetch(`${url}/api/log`);
    expect(response.headers.get("transfer-encoding")).toBe("chunked");
    const chunks: string[] = [];
    for await (const chunk of response.body ?? []) {
      chunks.push(new TextDecoder().decode(chunk));
    }
    expect(chunks).toEqual(["one", "two"]);
    await untilIdle();
  });

  test("send events until the client is gone", async () => {
    const { url, untilIdle, httpServer } = await run({ "src/api/ticks.ts": TICKS });
    const client = new AbortController();
    const response = await fetch(`${url}/api/ticks`, { signal: client.signal });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-cache");
    let text = "";
    for await (const chunk of response.body ?? []) {
      text += new TextDecoder().decode(chunk);
      if (text.includes("id: 1")) break;
    }
    expect(text).toStartWith("event: tick\nid: 0\nretry: 250\ndata: a\ndata: b\n\nevent: tick\n");
    client.abort();
    await untilIdle();
    expect((await httpServer()).running).toBe(true);
  });
});

test("a WebSocket route echoes, times out and frees its connection", async () => {
  const { url, untilIdle, httpServer, messages } = await run({
    "src/api/socket.ts": `${IMPORTS}import { log } from "@0xp/panio/std/core";
export async function WS(socket: WsSocket, { params }: { params: object }) {
  const early = await socket.receive(ms(5));
  await socket.send(early.ok ? "early" : early.error);
  while (socket.isOpen()) {
    const message = await socket.receive();
    if (!message.ok) {
      log("ended " + message.error);
    } else if (message.value.kind === "text") {
      await socket.send("echo " + message.value.data);
    } else {
      await socket.sendBytes(message.value.data);
    }
  }
}
`,
  });
  const target = `${url}/api/socket`;
  const plain = await fetch(target);
  expect([plain.status, plain.headers.get("upgrade")]).toEqual([426, "websocket"]);

  const socket = new WebSocket(target.replace("http", "ws"));
  socket.binaryType = "arraybuffer";
  const received: unknown[] = [];
  socket.addEventListener("message", ({ data }) => received.push(data));
  await until(() => received.length === 1);
  socket.send("hei");
  socket.send(Uint8Array.of(1, 2));
  await until(() => received.length === 3);
  expect(received).toEqual(["timeout", "echo hei", Uint8Array.of(1, 2).buffer]);
  expect((await httpServer()).activeConnections).toBe(1);
  socket.close();
  await untilIdle();
  expect(messages).toContainEqual(expect.objectContaining({ message: "ended closed" }));
  expect((await httpServer()).requests.map(({ status }) => status)).toEqual([426, 101]);
});

describe("the port", () => {
  test("stays the same over a reload that cuts open streams, and is free after a stop", async () => {
    const { url, runner, messages } = await run({
      "src/api/ticks.ts": TICKS,
      "src/api/hello.ts": textRoute("hi"),
    });
    const stream = await fetch(`${url}/api/ticks`);
    await runner.reload();
    expect(stream.text()).rejects.toThrow();
    expect((await runner.snapshot()).httpServer?.url).toBe(url);
    expect(await (await fetch(`${url}/api/hello`)).text()).toBe("hi");
    await runner.stop();
    const { port } = new URL(url);
    const next = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("next") });
    await next.stop(true);
    expect(messages.filter(({ type }) => type === "app_error")).toEqual([]);
  });

  test("is the one of the app unless that needs privileges", async () => {
    const reply: ServerReply = { status: 200, headers: {}, body: "hi" };
    const segments = [{ kind: "static", text: "hi" }] as const;
    const routes = [{ file: "hi.ts", path: "/hi", key: "/hi", segments }];
    const handlers = new Map([["hi.ts", { GET: () => reply }]]);
    const { board, sim } = createSimBoard("esp32-c3", {
      http: { site: () => ({ routes, handlers }) },
    });
    cleanups.push(async () => sim.dispose());
    const { httpServer, wifi } = board.hal;
    if (httpServer === undefined || wifi === undefined) throw new Error("no Wi-Fi");
    const limits = { maxConnections: 4, rxBufferSize: 2048, txBufferSize: 1024 };
    expect(sim.snapshot().httpServer).toBeUndefined();
    expect(await httpServer.start({ port: 80, ...limits })).toEqual(ok(undefined));
    expect(await httpServer.start({ port: 80, ...limits })).toEqual(err("already_running"));
    const port = httpServer.port();
    expect(port).toBeGreaterThanOrEqual(1024);
    const status = async () => (await fetch(`http://127.0.0.1:${port}/hi`)).status;
    expect(await status()).toBe(503);
    await wifi.startAp("panio");
    expect(await status()).toBe(200);
    await httpServer.stop();
    expect([httpServer.isRunning(), httpServer.port()]).toEqual([false, 0]);
    expect(status()).rejects.toThrow();

    const other = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("") });
    expect(await httpServer.start({ port, ...limits })).toEqual(err("bind_failed"));
    await other.stop(true);
    expect(await httpServer.start({ port, ...limits })).toEqual(ok(undefined));
    expect(httpServer.port()).toBe(port);
    expect(await status()).toBe(200);
  });

  test("is chosen and printed by the CLI", async () => {
    const root = await createProject({ "src/api/hello.ts": textRoute("hi") });
    let output = "";
    const print = (text: string) => void (output += text);
    const cli = async (httpPort: string) =>
      runSimCli([root, "--headless", "--http-port", httpPort], {
        stdout: print,
        stderr: print,
        signal: AbortSignal.timeout(300),
      });
    expect(await cli("0")).toBe(0);
    expect(output).toMatch(/^HTTP server: http:\/\/127\.0\.0\.1:\d+ \(port 80 of the board\)$/mu);
    expect(await cli("x")).toBe(2);
    expect(output).toContain(`--http-port is "x"`);
  });
});

test("boards without Wi-Fi have no HTTP server", () => {
  const { board, sim } = createSimBoard("pico");
  expect(board.hal.httpServer).toBeUndefined();
  expect(sim.snapshot()).not.toHaveProperty("httpServer");
});
