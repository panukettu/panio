import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { build, doctor } from "@0xp/panio";
import { Simulator } from "@0xp/panio/hal-sim";

type Files = Readonly<Record<string, string>>;

const HTTP = `import { Response, type Request, type RouteContext, type WsMessage, type WsSocket } from "@0xp/panio/std/http";
  import { type Duration, log, ms, sleep } from "@0xp/panio/std";\n`;

/** Bytes of a message that the server can receive and send. */
const CAPACITY = 256;
const CONNECTIONS = 3;

function config(memory: string): string {
  return `import { defineConfig } from "@0xp/panio";
    export default defineConfig({ board: "picow"${memory} });`;
}

function main(state: string): string {
  return `import { board } from "@0xp/panio/board";
    import { HttpServer, Program, Wifi, log, ms, sleep } from "@0xp/panio/std";
    const server = new HttpServer(board.wifi, {
      port: 0, maxConnections: ${CONNECTIONS}, rxBufferSize: ${CAPACITY}, txBufferSize: ${CAPACITY},
    });
    const wifi = new Wifi(board.wifi);
    export const program = new Program(board, {
      devices: { server, wifi },
      state: { restarting: false${state} },
    });
    program.spawn(async () => {
      await wifi.startAp("sockets");
      await server.start();
      log(\`port \${server.port()}\`);
      while (!program.state.restarting) await sleep(ms(5));
      await server.stop();
      await sleep(ms(300));
      await server.start();
      log(\`port \${server.port()}\`);
    });`;
}

const ROUTES: Files = {
  "src/api/ping.ts": `${HTTP} export const GET = () => new Response("pong");`,
  "src/api/restart.ts": `${HTTP}
    import { program } from "../main.ts";
    export function POST() {
      program.state.restarting = true;
      return new Response("", { status: 202 });
    }`,
  "src/api/rooms/[room].ts": `${HTTP}
    export async function WS(socket: WsSocket, { params }: RouteContext<"room">) {
      while (true) {
        const msg = await socket.receive();
        if (!msg.ok) {
          log(\`left \${msg.error}\`);
          return;
        }
        if (msg.value.kind === "text") {
          const { data } = msg.value;
          await socket.send(\`\${params.room}: \${data}\`);
          if (data === "leave") return;
          continue;
        }
        const { data } = msg.value;
        let sum = 0;
        for (const byte of data) sum += byte;
        await socket.send(\`\${data.length} \${data[1] ?? -1} \${sum}\`);
        await socket.sendBytes(msg.value.data);
      }
    }`,
  "src/api/patient.ts": `${HTTP}
    export async function WS(socket: WsSocket) {
      const early = await socket.receive(ms(150));
      await socket.send(\`\${early.ok ? "early" : early.error} \${socket.isOpen()}\`);
      const late = await socket.receive(ms(3000));
      if (late.ok && late.value.kind === "text") await socket.send(late.value.data);
      const none = await socket.receive(ms(1));
      await socket.send(none.ok ? "more" : none.error);
      await socket.receive();
    }`,
  "src/api/closing.ts": `${HTTP}
    async function next(socket: WsSocket) {
      return await socket.receive();
    }
    export async function WS(socket: WsSocket) {
      const msg = await next(socket);
      await socket.close();
      const sent = await socket.send("late");
      const got = await next(socket);
      log(\`closed \${msg.ok} \${socket.isOpen()} \${sent.ok ? "sent" : sent.error} \${got.ok ? "got" : got.error}\`);
    }`,
  "src/api/sizes.ts": `${HTTP}
    const LARGE: readonly number[] = new Array(${CAPACITY + 1}).fill(7);
    const SMALL: readonly number[] = [1, 2, 255];
    export async function WS(socket: WsSocket) {
      const msg = await socket.receive();
      if (!msg.ok || msg.value.kind !== "text") return;
      const text = await socket.send(\`\${msg.value.data}!\`);
      const bytes = await socket.sendBytes(LARGE);
      await socket.sendBytes(SMALL);
      await socket.send(\`\${text.ok ? "sent" : text.error} \${bytes.ok ? "sent" : bytes.error}\`);
    }`,
  "src/api/optional.ts": `${HTTP}
    interface Settings { readonly timeout?: Duration }
    async function next(socket: WsSocket, timeout?: Duration) {
      return await socket.receive(timeout);
    }
    export async function WS(socket: WsSocket) {
      const settings: Settings = {};
      const omitted = await next(socket);
      const missing = await next(socket, undefined);
      const field = await socket.receive(settings.timeout);
      const other = await socket.receive(field.ok ? undefined : ms(1));
      const late = await socket.receive(other.ok ? ms(20) : undefined);
      await socket.send(\`\${omitted.ok} \${missing.ok} \${field.ok} \${other.ok} \${late.ok ? "late" : late.error}\`);
    }`,
  "src/api/ticks.ts": `${HTTP}
    export async function WS(socket: WsSocket) {
      while (true) {
        const tick = await socket.send("tick");
        if (!tick.ok) {
          log(\`ticks \${tick.error} \${socket.isOpen()}\`);
          return;
        }
        await sleep(ms(5));
      }
    }`,
  "src/api/ahead.ts": `${HTTP}
    export async function WS(socket: WsSocket) {
      const first = await socket.receive();
      if (!first.ok || first.value.kind !== "text") return;
      await socket.sendBytes([]);
      await sleep(ms(50));
      await socket.send("busy");
      await socket.send(first.value.data);
      const second = await socket.receive();
      if (second.ok && second.value.kind === "text") await socket.send(second.value.data);
      while ((await socket.send("tick")).ok) await sleep(ms(5));
      log(\`ahead \${socket.isOpen()}\`);
    }`,
  "src/api/both.ts": `${HTTP}
    export const GET = () => new Response("page");
    export function WS(socket: WsSocket) {
      log(\`sync \${socket.isOpen()}\`);
    }`,
};

const PLAIN_FILES: Files = { "panio.config.ts": config(""), "src/main.ts": main(""), ...ROUTES };

const HEAP_FILES: Files = {
  ...ROUTES,
  "panio.config.ts": config(", memory: { heap: 4096 }"),
  "src/main.ts": main(', note: "none"'),
  "src/api/keep.ts": `${HTTP}
    import { program } from "../main.ts";
    export async function WS(socket: WsSocket) {
      const first = await socket.receive();
      const second = await socket.receive();
      if (!first.ok || !second.ok) return;
      const kept: WsMessage[] = [first.value, second.value];
      if (first.value.kind === "text") program.state.note = first.value.data;
      const bytes = second.value.kind === "binary" ? [...second.value.data, 10] : [];
      const { note } = program.state;
      await socket.receive(ms(5));
      await socket.send(\`\${kept.length} \${note} \${bytes.length} \${bytes[2] ?? -1}\`);
    }
    export function DELETE() {
      program.state.note = "none";
      return new Response("gone");
    }`,
};

/* ---- Servers ---- */

const ROOT = path.join(import.meta.dir, "../..");
const HAL = ["posix_net.c", "posix_wifi.c"].map((name) => path.join(import.meta.dir, name));
const DEADLINE_MS = 3000;

interface Server {
  readonly logs: readonly string[];
  readonly stop: () => Promise<unknown>;
}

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

/** Ends the process with 0 if nothing is left on the heap. */
const HEAP_PROBE = `#include <signal.h>
#include <unistd.h>
#include "panio_heap.h"
static void stop(int number) {
  (void)number;
  _exit(panio_heap_used() == 0 ? 0 : 1);
}
__attribute__((constructor)) static void watch(void) { signal(SIGTERM, stop); }
`;

const liveChildren = new Set<ReturnType<typeof Bun.spawn>>();
process.once("exit", () => {
  for (const child of liveChildren) {
    child.kill("SIGKILL");
  }
});

async function runC11(projectRoot: string): Promise<Server> {
  const result = await build({ projectRoot, target: "host", hostHalSources: HAL });
  if (!result.ok) {
    throw new Error(Bun.inspect(result, { depth: 6 }));
  }
  const outDir = path.join(projectRoot, "build/picow");
  const [binary, probe] = ["server", "probe.c"].map((name) => path.join(outDir, name));
  await Bun.write(probe ?? "", HEAP_PROBE);
  const runtime = ["rt/panio_rt.c", "rt/panio_heap.c", "http/panio_http.c", "http/panio_ws.c"];
  const compiler = Bun.spawnSync(
    [
      ...["cc", "-std=c11", "-O1", "-g", "-Wall", "-Wextra", "-Werror", "-Wno-unused-function"],
      ...["-fsanitize=address,undefined", "-fno-sanitize-recover=all"],
      ...["include", "rt", "http"].map((name) => `-Iruntime/${name}`),
      ...["-DPANIO_USE_WIFI=1", "-DPANIO_USE_HTTP=1", "-DPANIO_USE_WS=1", "-DPANIO_CORES=2"],
      ...runtime.map((name) => `runtime/${name}`),
      ...[...HAL, probe ?? "", path.join(outDir, "app.c"), "-pthread", "-lm", "-o", binary ?? ""],
    ],
    { cwd: ROOT },
  );
  expect(compiler.stderr.toString()).toBe("");
  const child = Bun.spawn([binary ?? ""], { stderr: "pipe" });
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

async function until(isDone: () => boolean, describeState: () => string): Promise<void> {
  const deadline = performance.now() + DEADLINE_MS;
  while (!isDone()) {
    if (performance.now() > deadline) {
      throw new Error(describeState());
    }
    await Bun.sleep(2);
  }
}

async function logged({ logs }: Server, pattern: RegExp, count = 1): Promise<string[]> {
  const found = () => logs.filter((line) => pattern.test(line));
  await until(
    () => found().length >= count,
    () => `no ${pattern} in the log:\n${logs.join("\n")}`,
  );
  return found();
}

async function serverUrl(server: Server, starts: number): Promise<string> {
  const line = (await logged(server, /^port /u, starts)).at(-1);
  return `http://127.0.0.1:${line?.slice("port ".length)}`;
}

/* ---- Clients ---- */

interface Client {
  readonly socket: WebSocket;
  /** Whether the server has accepted it, also if it is closed again; unknown until then. */
  readonly isAccepted: () => boolean | undefined;
  /** Texts as they are, and bytes as arrays. */
  readonly messages: readonly unknown[];
  /** The code of the end, once it has come. */
  readonly codes: readonly number[];
}

function open(url: string): Client {
  const socket = new WebSocket(url.replace("http", "ws"));
  socket.binaryType = "arraybuffer";
  const messages: unknown[] = [];
  const codes: number[] = [];
  let isAccepted: boolean | undefined;
  socket.addEventListener("open", () => {
    isAccepted = true;
  });
  socket.addEventListener("message", ({ data }) => {
    messages.push(data instanceof ArrayBuffer ? [...new Uint8Array(data)] : data);
  });
  socket.addEventListener("close", ({ code }) => {
    isAccepted ??= false;
    codes.push(code);
  });
  return { socket, isAccepted: () => isAccepted, messages, codes };
}

/** Tries again while other clients are still on their way out. */
async function connect(url: string): Promise<Client> {
  const deadline = performance.now() + DEADLINE_MS;
  for (;;) {
    const client = open(url);
    await until(
      () => client.isAccepted() !== undefined,
      () => "still connecting",
    );
    if (client.isAccepted()) {
      return client;
    }
    expect(performance.now()).toBeLessThan(deadline);
    await Bun.sleep(5);
  }
}

async function received({ messages }: Client, count: number): Promise<readonly unknown[]> {
  await until(
    () => messages.length >= count,
    () => `only ${JSON.stringify(messages)}`,
  );
  return messages;
}

async function closed({ codes }: Client): Promise<number | undefined> {
  await until(
    () => codes.length > 0,
    () => "still open",
  );
  return codes[0];
}

const UPGRADE = [
  "Host: panio",
  "Connection: keep-alive, Upgrade",
  "Upgrade: websocket",
  "Sec-WebSocket-Version: 13",
];

const KEY = "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==";
const ACCEPTED = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n`;

/** Sends the bytes at once, and returns what the server says until it closes the connection. */
async function exchange(url: string, head: readonly string[], rest: Uint8Array): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let isClosed = false;
  let failure: Error | undefined;
  const { hostname, port } = new URL(url);
  const socket = await Bun.connect({
    hostname,
    port: Number(port),
    socket: {
      data: (_, chunk) => void chunks.push(new Uint8Array(chunk)),
      close: () => void (isClosed = true),
      error: (_, error) => void (failure = error),
    },
  });
  socket.write(Buffer.concat([Buffer.from(`${head.join("\r\n")}\r\n\r\n`), rest]));
  await until(
    () => isClosed,
    () => `still open: ${Buffer.concat(chunks).toString()}`,
  );
  expect(failure).toBeUndefined();
  return Buffer.concat(chunks);
}

/** A frame of a client with a short payload. */
function frame(first: number, payload: string | readonly number[]): Uint8Array {
  const bytes = typeof payload === "string" ? [...Buffer.from(payload)] : payload;
  const mask = [1, 2, 3, 4];
  const masked = bytes.map((byte, index) => byte ^ (mask[index % 4] ?? 0));
  return Uint8Array.from([first, 0x80 + bytes.length, ...mask, ...masked]);
}

/* ---- Tests ---- */

describe.each([
  { name: "hal-sim", start: simulate, files: PLAIN_FILES, hasHeap: false },
  { name: "C11", start: runC11, files: PLAIN_FILES, hasHeap: false },
  { name: "hal-sim with a heap", start: simulate, files: HEAP_FILES, hasHeap: true },
  { name: "C11 with a heap", start: runC11, files: HEAP_FILES, hasHeap: true },
])("$name", ({ start, files, hasHeap }) => {
  const isFirmware = start === runC11;
  let projectRoot: string;
  let server: Server;
  let url: string;

  beforeAll(async () => {
    projectRoot = await createProject(files);
    server = await start(projectRoot);
    url = await serverUrl(server, 1);
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
    if (projectRoot) {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  test("echoes texts to clients next to each other, with the room of each", async () => {
    const [ann, bob] = await Promise.all([
      connect(`${url}/api/rooms/ann`),
      connect(`${url}/api/rooms/b%20%C3%B6`),
    ]);
    ann.socket.send("hyvää päivää 🚀");
    ann.socket.send("");
    bob.socket.send("moi");
    ann.socket.send("leave");
    expect(await received(ann, 3)).toEqual(["ann: hyvää päivää 🚀", "ann: ", "ann: leave"]);
    expect(await received(bob, 1)).toEqual(["b ö: moi"]);
    expect(await closed(ann)).toBe(1000);
    bob.socket.close();
    await logged(server, /^left closed$/u);
  });

  test("reads the bytes of a message and sends them back", async () => {
    const client = await connect(`${url}/api/rooms/bytes`);
    const long = Array.from({ length: CAPACITY }, (_, index) => index % 256);
    for (const bytes of [[1, 0, 255], [], long]) {
      client.socket.send(Uint8Array.from(bytes));
    }
    expect(await received(client, 6)).toEqual([
      ...["3 0 256", [1, 0, 255]],
      ...["0 -1 0", []],
      ...[`${CAPACITY} 1 ${long.reduce((a, b) => a + b, 0)}`, long],
    ]);
    client.socket.close();
    await closed(client);
  });

  test("a timeout leaves the connection open", async () => {
    const begin = performance.now();
    const client = await connect(`${url}/api/patient`);
    expect(await received(client, 1)).toEqual(["timeout true"]);
    expect(performance.now() - begin).toBeGreaterThan(140);
    client.socket.send("late");
    expect(await received(client, 3)).toEqual(["timeout true", "late", "timeout"]);
    client.socket.close();
    await closed(client);
  });

  test("a timeout that is missing waits like none", async () => {
    const client = await connect(`${url}/api/optional`);
    for (const text of ["a", "b", "c", "d"]) {
      await Bun.sleep(30);
      client.socket.send(text);
    }
    expect(await received(client, 1)).toEqual(["true true true true timeout"]);
    expect(await closed(client)).toBe(1000);
  });

  test("a program that only sends notices that the client leaves", async () => {
    const client = await connect(`${url}/api/ticks`);
    await received(client, 3);
    client.socket.close(1000);
    expect(await closed(client)).toBe(1000);
    expect(await logged(server, /^ticks /u)).toEqual(["ticks closed false"]);
  });

  test("sending keeps the message that the program uses, and those that it has not received", async () => {
    const client = await connect(`${url}/api/ahead`);
    let code: number | undefined;
    try {
      client.socket.send("first");
      await received(client, 1);
      client.socket.send("second");
      expect((await received(client, 5)).slice(0, 5)).toEqual([
        [],
        "busy",
        "first",
        "second",
        "tick",
      ]);
    } finally {
      client.socket.close(1000);
      code = await closed(client);
    }
    expect(code).toBe(1000);
    expect(await logged(server, /^ahead /u)).toEqual(["ahead false"]);
  });

  test("ends connections with messages that are too long, and takes new ones", async () => {
    for (const size of [CAPACITY + 1, 20 * CAPACITY, 300 * CAPACITY, CAPACITY + 1]) {
      const client = await connect(`${url}/api/rooms/large`);
      client.socket.send("x".repeat(size));
      expect(await closed(client)).toBe(1009);
    }
  });

  test("closes for the program, which then can neither send nor receive", async () => {
    const client = await connect(`${url}/api/closing`);
    client.socket.send("bye");
    expect(await closed(client)).toBe(1000);
    expect(client.messages).toEqual([]);
    expect(await logged(server, /^closed /u)).toEqual(["closed true false closed closed"]);
  });

  test("sends only what fits", async () => {
    const client = await connect(`${url}/api/sizes`);
    client.socket.send("x".repeat(CAPACITY));
    expect(await received(client, 2)).toEqual([[1, 2, 255], "buffer_overflow buffer_overflow"]);
    expect(await closed(client)).toBe(1000);
    const exact = await connect(`${url}/api/sizes`);
    exact.socket.send("x".repeat(CAPACITY - 1));
    expect((await received(exact, 1))[0]).toBe(`${"x".repeat(CAPACITY - 1)}!`);
    expect(await closed(exact)).toBe(1000);
  });

  test("answers requests that are no handshake", async () => {
    const page = await fetch(`${url}/api/rooms/ann`);
    expect([page.status, page.headers.get("upgrade")]).toEqual([426, "websocket"]);
    const post = await fetch(`${url}/api/rooms/ann`, { method: "POST", body: "x" });
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET"]);
    const head = ["GET /api/rooms/ann HTTP/1.1", ...UPGRADE, "Connection: close"];
    const invalid = await exchange(url, head, new Uint8Array());
    expect(invalid.toString()).toStartWith("HTTP/1.1 400 ");
  });

  test("a route can have both a page and a WebSocket", async () => {
    expect(await (await fetch(`${url}/api/both`)).text()).toBe("page");
    expect(await closed(await connect(`${url}/api/both`))).toBe(1000);
    await logged(server, /^sync true$/u);
  });

  test("leaves the last connection to requests that end", async () => {
    const clients: Client[] = [];
    try {
      while (clients.length < CONNECTIONS - 1) {
        clients.push(await connect(`${url}/api/rooms/full`));
      }
      const head = ["GET /api/rooms/full HTTP/1.1", ...UPGRADE, "Connection: close"];
      const refused = await exchange(url, [...head, KEY], new Uint8Array());
      expect(refused.toString()).toStartWith("HTTP/1.1 503 ");
      const ping = await fetch(`${url}/api/ping`);
      expect([ping.status, await ping.text()]).toEqual([200, "pong"]);
    } finally {
      for (const client of clients) client.socket.close();
      await Promise.all(clients.map(closed));
    }
  });

  test.skipIf(!isFirmware)(
    "takes frames behind the handshake, in parts and around pings",
    async () => {
      const head = ["GET /api/rooms/raw HTTP/1.1", ...UPGRADE];
      const frames = Buffer.concat([
        frame(0x01, "he"),
        frame(0x89, "are you there"),
        frame(0x80, "llo"),
        frame(0x81, "leave"),
      ]);
      const reply = await exchange(url, [...head, KEY], frames);
      expect(reply.toString("latin1")).toBe(
        `${ACCEPTED}\x8A\x0Dare you there\x81\x0Araw: hello\x81\x0Araw: leave\x88\x02\x03\xE8`,
      );
    },
  );

  test.skipIf(!isFirmware)("answers pings between the messages that it sends", async () => {
    const head = ["GET /api/ahead HTTP/1.1", ...UPGRADE, KEY];
    const frames = Buffer.concat([
      frame(0x81, "first"),
      frame(0x89, "1"),
      frame(0x8a, "unasked"),
      frame(0x81, "second"),
      frame(0x89, "2"),
      frame(0x88, [3, 232]),
    ]);
    const reply = await exchange(url, head, frames);
    expect(reply.toString("latin1")).toBe(
      `${ACCEPTED}\x8A\x011\x82\x00\x81\x04busy\x81\x05first\x8A\x012\x88\x02\x03\xE8`,
    );
  });

  test.skipIf(!isFirmware).each([
    ["code", [0, 5], "\x03\xEA"],
    ["reason", [3, 232, 255], "\x03\xEF"],
  ])("the client gets the answer to a close with an invalid %s", async (_, payload, code) => {
    const head = ["GET /api/rooms/invalid HTTP/1.1", ...UPGRADE, KEY];
    const rest = Buffer.concat([frame(0x88, payload), Buffer.alloc(4 * CAPACITY)]);
    const reply = await exchange(url, head, rest);
    expect(reply.toString("latin1")).toBe(`${ACCEPTED}\x88\x02${code}`);
  });

  test.skipIf(!hasHeap)(
    "keeps messages on the heap for as long as something needs them",
    async () => {
      const client = await connect(`${url}/api/keep`);
      client.socket.send("a note");
      client.socket.send(Uint8Array.of(7, 8, 9));
      expect(await received(client, 1)).toEqual(["2 a note 4 9"]);
      expect(await closed(client)).toBe(1000);
      const gone = await fetch(`${url}/api/keep`, { method: "DELETE" });
      expect(await gone.text()).toBe("gone");
    },
  );

  test("a server that stops drops its clients and takes new ones when it starts again", async () => {
    const ended = server.logs.filter((line) => line === "left closed").length;
    const client = await connect(`${url}/api/rooms/stop`);
    client.socket.send("here");
    await received(client, 1);
    expect((await fetch(`${url}/api/restart`, { method: "POST" })).status).toBe(202);
    await closed(client);
    await logged(server, /^left closed$/u, ended + 1);
    url = await serverUrl(server, 2);
    const next = await connect(`${url}/api/rooms/again`);
    next.socket.send("back");
    expect(await received(next, 1)).toEqual(["again: back"]);
    next.socket.close();
    await logged(server, /^left closed$/u, ended + 2);
  });

  test("leaves nothing on the heap", async () => {
    expect(await server.stop()).toBe(isFirmware ? 0 : undefined);
  });
});

const { boards } = await doctor({ projectRoot: ROOT, boards: ["esp32-c6"] });

test.skipIf(boards.some(({ ready }) => !ready))(
  "the firmware for an ESP32-C6 has WebSockets, but no heap",
  async () => {
    const projectRoot = await createProject(PLAIN_FILES);
    const result = await build({ projectRoot, board: "esp32-c6" });
    const { firmware } = result.ok ? result : { firmware: undefined };
    const { elfPath = "", flashBytes = 0, sramBytes = 0 } = firmware ?? {};
    const elf = Buffer.from(await Bun.file(elfPath).arrayBuffer());
    await rm(projectRoot, { recursive: true });
    console.log(`esp32-c6: flash ${flashBytes} B, sram ${sramBytes} B`);
    const wanted = ["panio_ws_write_upgrade", "panio_ws_feed", "panio_ws_encode"];
    expect([...wanted, "panio_heap"].filter((symbol) => elf.includes(symbol))).toEqual(wanted);
  },
  120_000,
);
