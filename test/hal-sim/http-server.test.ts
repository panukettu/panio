import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { type Socket, connect } from "node:net";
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

import { bundleWeb } from "#web";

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

/** For what `fetch` does not send. Collects the reply until the test ends. */
async function sendRaw(url: string, head: string, body = "") {
  const { hostname, port } = new URL(url);
  const socket: Socket = connect(Number(port), hostname);
  cleanups.push(() => void socket.destroy());
  const reply = { text: "", bytes: 0, socket };
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    reply.bytes += chunk.length;
    if (reply.text.length < 1000) reply.text += chunk.toString("latin1");
  });
  socket.write(`${head.trim().replaceAll("\n", "\r\n")}\r\nHost: panio\r\n\r\n${body}`);
  return reply;
}

async function rawStatus(url: string, head: string, body?: string): Promise<number> {
  const reply = await sendRaw(url, head, body);
  await until(() => reply.text.includes("\r\n\r\n"));
  return Number(reply.text.split(" ")[1]);
}

const HANDSHAKE = `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==
Sec-WebSocket-Version: 13`;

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

describe("a request body", () => {
  test("that is chunked, stalls or breaks off frees its connection and is no app error", async () => {
    const { url, untilIdle, httpServer, errors } = await run({
      "src/main.ts": serverApp("{ maxConnections: 1 }"),
      "src/api/echo.ts": ECHO,
    });
    const chunked = "POST /api/echo HTTP/1.1\nTransfer-Encoding: chunked";
    expect(await rawStatus(url, chunked, "2\r\nhi\r\n0\r\n\r\n")).toBe(501);
    const partial = "POST /api/echo HTTP/1.1\nContent-Length: 10";
    const broken = await sendRaw(url, partial, "half");
    await until(async () => (await httpServer()).activeConnections === 1);
    broken.socket.destroy();
    await untilIdle();
    expect(await rawStatus(url, partial, "half")).toBe(408);
    await untilIdle();
    expect(await (await fetch(`${url}/api/echo`, { method: "POST", body: "hi" })).text()).toBe(
      "hi",
    );
    expect((await httpServer()).requests.map(({ status }) => status)).toEqual([501, 400, 408, 200]);
    expect(errors()).toEqual([]);
  });
});

describe("a client that leaves", () => {
  test("frees its connection though the handler waits for something else", async () => {
    const wait = "await new Promise<void>((resolve) => { release.push(resolve); });";
    const { url, untilIdle, httpServer, errors } = await run({
      "src/api/_release.ts": "export const release: (() => void)[] = [];\n",
      "src/api/plain.ts": `${IMPORTS}import { release } from "./_release.ts";
export async function GET() { ${wait} return Response.text("late"); }
export function DELETE() {
  for (const resolve of release) resolve();
  return Response.text(String(release.length));
}
`,
      "src/api/stream.ts": `${IMPORTS}import { release } from "./_release.ts";
export function GET() {
  return Response.stream(async (writer) => { await writer.write("one"); ${wait} await writer.write("two"); });
}
`,
      "src/api/socket.ts": `${IMPORTS}import { release } from "./_release.ts";
export async function WS(socket: WsSocket) { ${wait} await socket.send("late"); }
`,
    });
    const client = new AbortController();
    const plain = fetch(`${url}/api/plain`, { signal: client.signal });
    const stream = await fetch(`${url}/api/stream`, { signal: client.signal });
    const socket = new WebSocket(`${url.replace("http", "ws")}/api/socket`);
    await until(async () => (await httpServer()).activeConnections === 3);
    await until(() => socket.readyState === WebSocket.OPEN);
    const cut = [expect(plain).rejects.toThrow(), expect(stream.text()).rejects.toThrow()];
    client.abort();
    socket.close();
    await untilIdle();
    await Promise.all(cut);

    const released = await fetch(`${url}/api/plain`, { method: "DELETE" });
    expect(await released.text()).toBe("3");
    await untilIdle();
    expect(await rawStatus(url, "GET /none HTTP/1.1")).toBe(404);
    expect((await httpServer()).activeConnections).toBe(0);
    expect(errors()).toEqual([]);
  });
});

describe("static assets", () => {
  test("stay inside their directory, and directories stand for their index.html", async () => {
    const { projectRoot, url } = await run({
      "src/web/public/sub/index.html": "sub",
      "src/web/public/sub/.DS_Store": "finder",
      "src/web/public/Thumbs.db": "explorer",
      "src/web/public/.well-known/panio.txt": "known",
      "src/web/public/app.WASM": "wasm",
      "src/web/public/data.bin": "bin",
      "secret/index.html": "secret",
    });
    const publicDir = path.join(projectRoot, "src/web/public");
    await symlink(path.join(projectRoot, "secret"), path.join(publicDir, "outside"));
    await symlink("../main.ts", path.join(publicDir, "main.txt"));
    await symlink("sub/index.html", path.join(publicDir, "inside.html"));
    const read = async (target: string) => {
      const response = await fetch(url + target);
      return response.ok
        ? [response.headers.get("content-type"), await response.text()]
        : response.status;
    };
    const html = "text/html; charset=utf-8";
    expect(await read("/sub")).toEqual([html, "sub"]);
    expect(await read("/sub/")).toEqual([html, "sub"]);
    expect(await read("/.well-known/panio.txt")).toEqual(["text/plain; charset=utf-8", "known"]);
    expect(await read("/app.WASM")).toEqual(["application/wasm", "wasm"]);
    expect(await read("/data.bin")).toEqual(["application/octet-stream", "bin"]);
    for (const hidden of [
      "/inside.html",
      "/outside",
      "/outside/index.html",
      "/main.txt",
      "/sub/.DS_Store",
      "/Thumbs.db",
      "/data.bin/",
      "/.well-known",
    ]) {
      expect([hidden, await read(hidden)]).toEqual([hidden, 404]);
    }
    const anyCopy = await fetch(`${url}/sub`, { headers: { "if-none-match": "*" } });
    expect(anyCopy.status).toBe(304);

    const { board, sim } = createSimBoard("picow", {
      http: { site: () => ({ routes: [], handlers: new Map(), publicDir: `${publicDir}/` }) },
    });
    cleanups.push(async () => sim.dispose());
    await board.hal.wifi?.startAp("panio");
    const limits = { maxConnections: 4, rxBufferSize: 2048, txBufferSize: 1024 };
    await board.hal.httpServer?.start({ port: 80, ...limits });
    const direct = await fetch(`http://127.0.0.1:${board.hal.httpServer?.port()}/sub`);
    expect(await direct.text()).toBe("sub");
  });

  test("are watched in the directories that are served", async () => {
    const files = {
      "src/web/public/.well-known/panio.txt": "one",
      "src/api/.well-known/info.ts": textRoute("one"),
    };
    const { projectRoot, url, messages } = await run(files, { watch: true });
    const write = async (name: string, text: string) =>
      Bun.write(path.join(projectRoot, "src", name), text);
    await mkdir(path.join(projectRoot, "src/web/public/new"));
    await write("web/public/.DS_Store", "finder");
    await write("web/public/new/page.html", "new");
    await write("web/public/.well-known/panio.txt", "two");
    const changed = () =>
      messages.flatMap((message) => (message.type === "assets_changed" ? message.paths : []));
    await until(() => new Set(changed()).size >= 2);
    expect([...new Set(changed())].toSorted()).toEqual([
      "/.well-known/panio.txt",
      "/new/page.html",
    ]);

    expect(await (await fetch(`${url}/api/.well-known/info`)).text()).toBe("one");
    await write("api/.well-known/info.ts", textRoute("two"));
    await until(() => messages.some(({ type }) => type === "reloaded"));
    expect(await (await fetch(`${url}/api/.well-known/info`)).text()).toBe("two");
  });

  test("are served by type and tag below the routes, and follow edits without a restart", async () => {
    const { url, projectRoot, messages } = await run(
      {
        "src/api/hello.ts": textRoute("route"),
        "src/web/public/index.html": "<h1>one</h1>",
        "src/web/public/css/app.css": "body {}",
        "src/web/public/api/hello": "asset",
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
    await Bun.write(path.join(projectRoot, "src/web/public/index.html"), "<h1>two</h1>");
    expect(await (await revalidate()).text()).toBe("<h1>two</h1>");
    await until(() => messages.some(({ type }) => type === "assets_changed"));
    expect(messages).toContainEqual({ type: "assets_changed", paths: ["/index.html"] });
    expect(messages.map(({ type }) => type)).not.toContain("reloaded");
  });
});

const DOM = `export const jsx = (tag: string, { children }: { children: string }) =>
  Object.assign(document.createElement(tag), { textContent: children });`;

const PAGES = {
  "node_modules/dom/package.json": `{ "exports": { "./jsx-runtime": "./index.ts" } }`,
  "node_modules/dom/index.ts": DOM,
  "src/shared/types.ts": `export const STEP = "forty two";`,
  "src/shared/base.css": `p { color: red }`,
  "src/web/tsconfig.json": `{ "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "dom" } }`,
  "src/web/index.html": `<title>one</title><link rel="stylesheet" href="./style.css"><script type="module" src="./main.tsx"></script>`,
  "src/web/about/index.html": "<h1>About</h1>",
  "src/web/main.tsx": `import { STEP } from "../shared/types.ts"; document.body.append(<h1>{STEP}</h1>);`,
  "src/web/style.css": `@import "../shared/base.css"; h1 { color: teal }`,
  "src/web/public/logo.txt": "logo",
  "src/api/count.ts": `${IMPORTS}
import { program } from "../main.ts";
export function GET() { return Response.text(String(program.state.count += 1)); }
`,
};

const TEXT = "text/plain; charset=utf-8";
const HTML = "text/html; charset=utf-8";

async function read(url: string): Promise<string> {
  return (await fetch(url)).text();
}

describe("pages", () => {
  /** Edits a project that is watched, and waits for what comes of it. */
  async function runWatched(files: Files, options: SimRunnerOptions = {}) {
    const sim = await run(files, { watch: true, ...options });
    let seen = sim.messages.length;
    const edit = async (name: string, text: string | undefined, type: RunnerMessage["type"]) => {
      seen = sim.messages.length;
      const file = path.join(sim.projectRoot, name);
      await (text === undefined ? rm(file) : Bun.write(file, text));
      await until(() => sim.messages.slice(seen).some((message) => message.type === type));
      return sim.messages.slice(seen).find((message) => message.type === type);
    };
    return { ...sim, edit };
  }

  test("are served like public files, byte for byte as they were bundled", async () => {
    const { url, projectRoot, errors } = await run({
      ...PAGES,
      "src/api/about.ts": textRoute("route"),
      "src/web/api/about/index.html": "<h1>page</h1>",
    });
    const { files } = await bundleWeb({ projectRoot, directory: "src/web" });
    expect(files.length).toBeGreaterThan(4);
    const textOf = (name: string) =>
      new TextDecoder().decode(files.find((file) => file.name === name)?.bytes);
    for (const [target, name, type] of [
      ["/", "index.html", HTML],
      ["/index.html", "index.html", HTML],
      ["/about", "about/index.html", HTML],
      ["/about/", "about/index.html", HTML],
      ["/about/index.html", "about/index.html", HTML],
      ["/index.js", "index.js", "text/javascript; charset=utf-8"],
      ["/index.css", "index.css", "text/css; charset=utf-8"],
    ] as const) {
      const response = await fetch(url + target);
      expect([target, response.headers.get("content-type")]).toEqual([target, type]);
      expect(await response.text()).toBe(textOf(name));
      const etag = response.headers.get("etag") ?? "";
      const again = await fetch(url + target, { headers: { "if-none-match": etag } });
      expect([again.status, again.headers.get("etag"), await again.text()]).toEqual([
        304,
        etag,
        "",
      ]);
      const head = await fetch(url + target, { method: "HEAD" });
      expect(head.headers.get("content-length")).toBe(`${Buffer.byteLength(textOf(name))}`);
    }
    expect(await read(`${url}/logo.txt`)).toBe("logo");
    expect(await read(`${url}/api/about`)).toBe("route");
    expect((await fetch(url, { method: "POST" })).headers.get("allow")).toBe("GET, HEAD");
    for (const missing of ["/main.tsx", "/index.html/", "/public/logo.txt", "/about.html"]) {
      expect([missing, (await fetch(url + missing)).status]).toEqual([missing, 404]);
    }
    expect(errors()).toEqual([]);
  });

  test("follow edits without a restart, and with one if the app may use the file too", async () => {
    const { url, messages, edit } = await runWatched(PAGES);
    expect(await read(`${url}/api/count`)).toBe("8");
    const main = PAGES["src/web/main.tsx"].replace("{STEP}", "{STEP + ' more'}");
    expect(await edit("src/web/main.tsx", main, "assets_changed")).toMatchObject({
      paths: ["/index.js"],
    });
    expect(await read(`${url}/index.js`)).toContain(" more");
    await edit("src/web/more/index.html", "<h1>More</h1>", "assets_changed");
    expect(await read(`${url}/more`)).toContain("<h1>More</h1>");
    await edit("src/web/more/index.html", undefined, "assets_changed");
    expect((await fetch(`${url}/more`)).status).toBe(404);
    await edit("src/shared/base.css", "p { margin: 7px }", "assets_changed");
    expect(await read(`${url}/index.css`)).toContain("margin:7px");
    expect(messages.map(({ type }) => type)).not.toContain("reloaded");
    expect(await read(`${url}/api/count`)).toBe("9");

    await edit("src/shared/types.ts", `export const STEP = "forty three";`, "reloaded");
    expect(await read(`${url}/index.js`)).toContain("forty three");
    expect(await read(`${url}/api/count`)).toBe("8");
  });

  test("that cannot be bundled say why while the app goes on, and recover", async () => {
    const broken = { ...PAGES, "src/web/main.tsx": `\nimport "late";` };
    const { url, projectRoot, runner, messages, errors, edit } = await runWatched(broken);
    const place = `${path.join(projectRoot, "src/web/main.tsx")}:2:8: Could not resolve: "late"`;
    expect(errors()).toEqual([expect.stringContaining(place)]);
    expect(runner.errors).toMatchObject([{ source: "web" }]);
    for (const target of ["/", "/about", "/logo.txt"]) {
      const response = await fetch(url + target);
      expect([response.status, response.headers.get("content-type")]).toEqual([500, TEXT]);
      expect(await response.text()).toContain(place);
    }
    expect(await read(`${url}/api/count`)).toBe("8");

    await Bun.write(path.join(projectRoot, "node_modules/late/index.js"), `console.log("late")`);
    await edit("package.json", `{ "dependencies": { "late": "1.0.0" } }`, "assets_changed");
    expect(await read(`${url}/index.js`)).toContain("late");
    expect(runner.errors).toEqual([]);

    const failure = await edit("src/web/main.tsx", "const = 1;", "app_error");
    expect(failure).toMatchObject({ message: expect.stringContaining("src/web/main.tsx:1:7: ") });
    expect((await fetch(url)).status).toBe(500);
    await edit("src/web/main.tsx", "document.title = 'back'", "assets_changed");
    expect((await fetch(url)).status).toBe(200);
    expect(messages.map(({ type }) => type)).not.toContain("reloaded");
    expect(await read(`${url}/api/count`)).toBe("9");
  });

  test("and public files cannot share a URL", async () => {
    const other = { "src/web/public/INDEX.CSS": "in another case" };
    const files = { ...PAGES, ...other, "src/web/public/about": "file" };
    const { url, errors, edit } = await runWatched(files);
    expect(errors()).toEqual([
      expect.stringMatching(
        /src\/web\/public\/about:1:1: src\/web\/about\/index\.html .* \/about$/u,
      ),
    ]);
    expect((await fetch(`${url}/about`)).status).toBe(500);
    await edit("src/web/public/about", undefined, "assets_changed");
    expect(await read(`${url}/about`)).toContain("<h1>About</h1>");
    const clash = await edit("src/web/public/index.js", "old", "app_error");
    expect(clash).toMatchObject({
      message: expect.stringMatching(
        /src\/web\/public\/index\.js:1:1: src\/web\/index\.js .* \/index\.js$/u,
      ),
    });
  });

  test("load again after a restart that came with a public file", async () => {
    const { url, projectRoot, edit } = await runWatched(PAGES, { liveReload: true });
    const page = await read(url);
    await edit("src/main.ts", `${serverApp()}// edited`, "reloaded");
    expect(await read(url)).toBe(page);
    await Bun.write(path.join(projectRoot, "src/web/public/logo.txt"), "new");
    await edit("src/main.ts", serverApp(), "reloaded");
    expect(await read(url)).not.toBe(page);
  });

  test("may take longer to bundle than an app may take to load", async () => {
    const gate = path.join(workDir, crypto.randomUUID());
    const macro = `export async function wait() {
  await Bun.write("${gate}.reached", "");
  while (!(await Bun.file("${gate}").exists())) await Bun.sleep(2);
  return "bundled at last";
}`;
    const main = `import { wait } from "./macro.ts" with { type: "macro" }; document.title = wait();`;
    const files = { ...PAGES, "src/web/macro.ts": macro, "src/web/main.tsx": main };
    jest.useFakeTimers();
    const started = run(files);
    /* `Bun.sleep` waits for ever with fake timers. */
    while (!(await Bun.file(`${gate}.reached`).exists())) {
      await new Promise((resolve) => void setImmediate(resolve));
    }
    jest.advanceTimersByTime(20_000);
    jest.useRealTimers();
    await Bun.write(gate, "");
    const { url, errors } = await started;
    expect(errors()).toEqual([]);
    expect(await read(`${url}/index.js`)).toContain("bundled at last");
  });

  test("load again in the browser after a change when the CLI watches them", async () => {
    const root = await createProject({ ...PAGES, "src/web/public/plain.html": "<p>plain</p>" });
    const cli = new AbortController();
    let output = "";
    const print = (text: string) => void (output += text);
    const exited = runSimCli([root, "--headless", "--http-port", "0"], {
      stdout: print,
      stderr: print,
      signal: cli.signal,
    });
    cleanups.push(async () => {
      cli.abort();
      await exited;
    });
    await until(() => output.includes("HTTP server: "));
    const [url = ""] = /http:\S+/u.exec(output) ?? [];
    const versionOf = (page: string) => /<script>.*"(\d+)".*<\/script>$/u.exec(page)?.[1];
    const version = versionOf(await read(url));
    expect(version).toBeDefined();
    expect(versionOf(await read(`${url}/plain.html`))).toBe(version);
    expect(await read(`${url}/index.js`)).not.toContain("EventSource");

    const [source = ""] = /new EventSource\("([^"]+)"\)/u.exec(await read(url))?.slice(1) ?? [];
    const { body } = await fetch(url + source);
    const reader = body?.pipeThrough(new TextDecoderStream()).getReader();
    cleanups.push(async () => reader?.cancel());
    expect((await reader?.read())?.value).toEndWith(`data: ${version}\n\n`);
    await Bun.write(path.join(root, "src/web/main.tsx"), "const = 1;");
    const event = (await reader?.read())?.value;
    const failure = await fetch(url);
    expect([failure.status, failure.headers.get("content-type")]).toEqual([500, HTML]);
    const failed = await failure.text();
    expect(failed).toContain("src/web/main.tsx:1:7: ");
    expect(event).toEndWith(`data: ${versionOf(failed)}\n\n`);
    expect(versionOf(failed)).not.toBe(version);
    expect(output).toContain("src/web/main.tsx:1:7: ");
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

test("a stream whose response is invalid never starts", async () => {
  const { url, untilIdle, errors, messages } = await run({
    "src/api/bad.ts": `${IMPORTS}import { log } from "@0xp/panio/std/core";
export function GET() {
  return Response.stream(async () => log("started writing"), { status: 99 });
}
`,
  });
  expect((await fetch(`${url}/api/bad`)).status).toBe(500);
  await untilIdle();
  expect(errors()).toHaveLength(1);
  expect(messages).not.toContainEqual(expect.objectContaining({ message: "started writing" }));
});

test("streams and WebSockets end when the last link is lost", async () => {
  const { url, runner, untilIdle, errors } = await run({
    "src/api/ticks.ts": TICKS,
    "src/api/socket.ts": `${IMPORTS}
export async function WS(socket: WsSocket) { await socket.receive(); }
`,
    "src/api/leave.ts": `${IMPORTS}import { program } from "../main.ts";
export function GET() {
  return Response.sse(async (writer) => {
    await program.devices.wifi.disconnect();
    while (writer.isOpen()) await writer.send({ data: "x" });
  });
}
`,
  });
  const stream = await fetch(`${url}/api/ticks`);
  const socket = new WebSocket(`${url.replace("http", "ws")}/api/socket`);
  await until(() => socket.readyState === WebSocket.OPEN);
  await runner.send({ type: "wifiStopAp" });
  expect((await runner.snapshot()).httpServer?.activeConnections).toBe(2);
  const leave = async () => (await fetch(`${url}/api/leave`)).text();
  await Promise.all([
    expect(leave()).rejects.toThrow(),
    expect(stream.text()).rejects.toThrow(),
    until(() => socket.readyState === WebSocket.CLOSED),
  ]);
  await untilIdle();
  expect(errors()).toEqual([]);
});

describe("a WebSocket", () => {
  test("opens for a GET handshake only", async () => {
    const { url, messages } = await run({
      "src/api/plain.ts": `${IMPORTS}import { log } from "@0xp/panio/std/core";
export function GET() { log("plain was called"); return Response.text("plain"); }
`,
      "src/api/only.ts": `${IMPORTS}export async function WS() {}\n`,
      "src/api/both.ts": `${textRoute("both")}export async function WS() {}\n`,
    });
    const upgrade = `Connection: keep-alive, UPGRADE\nUpgrade: h2c, WebSocket\n${HANDSHAKE}`;
    expect(await rawStatus(url, `GET /api/both HTTP/1.1\n${upgrade}`)).toBe(101);
    expect(await rawStatus(url, "GET /api/both HTTP/1.1\nUpgrade: websocket")).toBe(200);
    expect(await rawStatus(url, "GET /api/only HTTP/1.1\nUpgrade: websocket")).toBe(426);
    expect(await rawStatus(url, `GET /api/plain HTTP/1.1\n${upgrade}`)).toBe(400);
    expect(messages).not.toContainEqual(expect.objectContaining({ message: "plain was called" }));
    const post = await sendRaw(url, `POST /api/only HTTP/1.1\nContent-Length: 0\n${upgrade}`);
    await until(() => post.text.includes("\r\n\r\n"));
    expect(post.text).toStartWith("HTTP/1.1 405 ");
    expect(post.text).toMatch(/^allow: GET\r$/imu);
  });

  test("makes the app wait for a slow client, and says which messages were dropped", async () => {
    const size = 60_000;
    const { url, messages, untilIdle } = await run({
      "src/main.ts": serverApp("{ txBufferSize: 65525 }"),
      "src/api/flood.ts": `${IMPORTS}import { log } from "@0xp/panio/std/core";
export async function WS(socket: WsSocket) {
  const text = "x".repeat(${size});
  const all = await Promise.all(Array.from({ length: 400 }, async () => socket.send(text)));
  let sent = all.filter(({ ok }) => ok).length;
  const errors = new Set(all.flatMap((result) => (result.ok ? [] : [result.error])));
  for (let count = 0; count < 500; count += 1) {
    if ((await socket.send(text)).ok) sent += 1;
  }
  const empty = await socket.send("");
  log(\`sent \${sent} \${[...errors].join()} \${empty.ok}\`);
}
`,
    });
    const upgrade = `Connection: Upgrade\nUpgrade: websocket\n${HANDSHAKE}`;
    const reply = await sendRaw(url, `GET /api/flood HTTP/1.1\n${upgrade}`);
    reply.socket.pause();
    await Bun.sleep(100);
    reply.socket.resume();
    await untilIdle();
    const [, sent, errors, isEmptySent] =
      messages
        .flatMap((message) => (message.type === "uart_log" ? [message.message] : []))
        .find((line) => line.startsWith("sent"))
        ?.split(" ") ?? [];
    expect([errors, isEmptySent]).toEqual(["io_error", "true"]);
    expect(Number(sent)).toBeWithin(500, 900);
    const frames = Math.floor(reply.bytes / size);
    expect(frames).toBe(Number(sent));
  });

  test("is closed when the app does not keep up with its messages", async () => {
    const { url, messages, untilIdle } = await run({
      "src/api/slow.ts": `${IMPORTS}import { log } from "@0xp/panio/std/core";
export async function WS(socket: WsSocket) {
  await socket.receive();
  while (socket.isOpen()) await sleep(ms(5));
  const next = await socket.receive();
  log("then " + (next.ok ? "a message" : next.error));
}
`,
    });
    const codes: number[] = [];
    for (const message of ["x".repeat(1000), ""]) {
      const socket = new WebSocket(`${url.replace("http", "ws")}/api/slow`);
      socket.addEventListener("close", ({ code }) => codes.push(code));
      await until(() => socket.readyState === WebSocket.OPEN);
      for (let count = 0; count < 1500; count += 1) socket.send(message);
      await untilIdle();
    }
    await until(() => codes.length === 2);
    expect(codes).toEqual([1009, 1009]);
    await until(() =>
      messages.some((message) => "message" in message && message.message === "then closed"),
    );
    expect(messages).not.toContainEqual(expect.objectContaining({ message: "then a message" }));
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

  test("can be asked for again after the routes have failed to load", async () => {
    const errors: unknown[] = [];
    const failure = new Error("no routes");
    let isBroken = true;
    const { board, sim } = createSimBoard("picow", {
      http: {
        site: async () => {
          if (isBroken) throw failure;
          return { routes: [], handlers: new Map() };
        },
        onError: (error) => errors.push(error),
      },
    });
    cleanups.push(async () => sim.dispose());
    const start = async () =>
      board.hal.httpServer?.start({
        port: 80,
        maxConnections: 4,
        rxBufferSize: 2048,
        txBufferSize: 1024,
      });
    expect(await start()).toEqual(err("io_error"));
    expect(errors).toEqual([failure]);
    isBroken = false;
    expect(await start()).toEqual(ok(undefined));
  });

  test("survives overlapping reloads and an app that blocks its worker", async () => {
    const { url, projectRoot, runner, messages, errors } = await run({
      "src/api/hello.ts": textRoute("hi"),
    });
    const boardsAfter = async (launch: Promise<void>) => {
      await launch;
      return messages.flatMap((message) => (message.type === "reloaded" ? [message.boardId] : []));
    };
    const launches = [runner.reload(), runner.reload(), runner.switchBoard("pico2w")];
    const boards = await Promise.all(launches.map(boardsAfter));
    expect(boards).toEqual([["pico2w"], ["pico2w"], ["pico2w"]]);
    expect(await (await fetch(`${url}/api/hello`)).text()).toBe("hi");

    const main = path.join(projectRoot, "src/main.ts");
    const app = await Bun.file(main).text();
    await Bun.write(
      main,
      `${app}program.spawn(async () => {
  while (!server.isRunning()) await new Promise((resolve) => { setTimeout(resolve, 1); });
  setTimeout(() => { while (true) {} }, 50);
});
`,
    );
    await runner.reload();
    await Bun.sleep(100);
    await Bun.write(main, app);
    await runner.reload();
    expect((await runner.snapshot()).httpServer?.url).toBe(url);
    expect(await (await fetch(`${url}/api/hello`)).text()).toBe("hi");
    expect(errors()).toEqual([]);
  });

  test("is open once an entry module has awaited it at its top level", async () => {
    const app = `${serverApp()}await wifi.startAp("panio");
const isStarted = await server.start();
log("top level " + isStarted.ok);
`.replace(/program\.spawn\(async \(\) => \{\n  const started[^]*?\n\}\);\n/u, "");
    const { url, errors } = await run({
      "src/main.ts": app,
      "src/api/hello.ts": textRoute("hi"),
    });
    expect(await (await fetch(`${url}/api/hello`)).text()).toBe("hi");
    expect(errors()).toEqual([]);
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

test.each([
  [{ api: null }, `"api" must be an object`],
  [{ api: { path: null } }, `"api.path" is null`],
  [{ web: null }, `"web" is null`],
  [{ api: { prefix: null } }, `"api.prefix" is null`],
  [{ api: { prefix: "/api/.." } }, `"api.prefix" is "/api/.."`],
  [{ api: { path: "src\\\\api" } }, `"api.path" is`],
  [{ web: "src/a/../web" }, `"web" is`],
  [{ web: "/src/web" }, `"web" is`],
  [{ web: "src/" }, `"web" is "src/", expected a directory under src/`],
  [{ web: "src/API/pages" }, `"api.path" and "web" overlap`],
  [{ entry: "src/Web/main.ts" }, `"entry" and "web" overlap`],
  [{ api: { static: "src/files" } }, `"api.static" was removed, move its files to src/web/public`],
  [{ web: "src/ui", api: { static: "src/files" } }, "move its files to src/ui/public"],
  [{ entry: null }, `"entry" is null`],
])("a project with %j is turned down like by the compiler", async (fields, problem) => {
  const root = await mkdtemp(path.join(workDir, "config-"));
  const config = JSON.stringify({ board: "picow", ...fields });
  await Bun.write(path.join(root, "panio.config.json"), config);
  await expect(startSimProject({ projectRoot: root, watch: false })).rejects.toThrow(problem);
});

test("files in the old place of the public ones are not lost silently", async () => {
  const start = async (files: Files) =>
    startSimProject({ projectRoot: await createProject(files), httpPort: 0, watch: false });
  await expect(start({ "src/public/css/app.css": "body {}" })).rejects.toThrow(
    "src/public is not served, move its files to src/web/public",
  );
  const runner = await start({ "src/public/.DS_Store": "finder" });
  await runner.stop();
});

test("a file in place of the routes is no route", async () => {
  const { url, errors } = await run({ "src/api": "", "src/web/public/index.html": "home" });
  expect(await (await fetch(url)).text()).toBe("home");
  expect(errors()).toEqual([]);
});

test("boards without Wi-Fi have no HTTP server", () => {
  const { board, sim } = createSimBoard("pico");
  expect(board.hal.httpServer).toBeUndefined();
  expect(sim.snapshot()).not.toHaveProperty("httpServer");
});
