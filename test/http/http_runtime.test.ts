import { afterAll, beforeAll, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadableStreamDefaultReader as WebReader } from "node:stream/web";

const root = join(import.meta.dir, "../..");
const engines = ["panio_http", "panio_json", "panio_ws"].map((name) => `runtime/http/${name}.c`);
const flags = [
  "-std=c11",
  "-Wall",
  "-Wextra",
  "-Wpedantic",
  "-Werror",
  "-Iruntime/include",
  "-Iruntime/rt",
  "-Iruntime/http",
  "-Itest/runtime",
];
const features = ["-DPANIO_USE_WIFI=1", "-DPANIO_USE_HTTP=1", "-DPANIO_USE_WS=1"];
let outDir: string;

beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), "panio-http-"));
});

afterAll(async () => {
  await rm(outDir, { recursive: true });
});

function run(cmd: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { cwd: root, timeout: 15_000 });
  expect({ exitCode, stderr: stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
  return stdout.toString();
}

function build(name: string, ...sources: string[]): string {
  const binary = join(outDir, name);
  run([
    "cc",
    ...flags,
    ...features,
    "-O1",
    "-g",
    "-fsanitize=address,undefined",
    "-fno-sanitize-recover=all",
    ...engines,
    "runtime/rt/panio_rt.c",
    ...sources,
    "-pthread",
    "-o",
    binary,
  ]);
  return binary;
}

test("C11 builds with HTTP and WebSocket independently disabled", () => {
  for (const defines of [[], features.slice(0, 2), features]) {
    run(["cc", ...flags, "-Os", ...defines, "-fsyntax-only", ...engines]);
  }
});

test("split requests, route captures, framing, JSON, WebSocket and virtual IRQs", () => {
  const binary = build("protocol", "test/runtime/mock_hal.c", "test/http/protocol.c");
  expect(run([binary])).toBe("ok\n");
}, 30_000);

async function fetchResponses(url: string) {
  const get = await fetch(`${url}/hello/a%2Fb?who=J%C3%B6rg+X`);
  expect(get.status).toBe(200);
  expect(await get.json()).toEqual({ id: "a/b", who: "Jörg X" });
  const body = "π".repeat(1600);
  const post = await fetch(`${url}/echo`, { method: "POST", body });
  expect(await post.text()).toBe(body);
  const stream = await fetch(`${url}/stream`);
  expect(stream.headers.get("transfer-encoding")).toBe("chunked");
  expect(await stream.text()).toBe("first second");
}

async function* readLines(reader: ReadableStreamDefaultReader<Uint8Array> | WebReader<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = "";
  let chunk = await reader.read();
  while (!chunk.done) {
    const lines = (pending + decoder.decode(chunk.value, { stream: true })).split(/\r?\n/);
    pending = lines.pop() ?? "";
    yield* lines;
    chunk = await reader.read();
  }
}

async function readPort(stdout: ReadableStream<Uint8Array>) {
  const reader = stdout.getReader();
  try {
    const line = await readLines(reader).next();
    if (line.done) {
      throw new Error("Server stdout ended before the newline after the port");
    }
    return Number(line.value);
  } finally {
    reader.releaseLock();
  }
}

async function readEvent(lines: AsyncIterable<string>) {
  const fields = new Map<string, string>();
  const data: string[] = [];
  for await (const line of lines) {
    if (!line) {
      return {
        event: fields.get("event"),
        lastEventId: fields.get("id"),
        retry: Number(fields.get("retry")),
        data: data.join("\n"),
      };
    }
    const colon = line.indexOf(":");
    const field = line.slice(0, colon);
    const value = line.slice(colon + 1).replace(/^ /, "");
    if (field === "data") {
      data.push(value);
    } else {
      fields.set(field, value);
    }
  }
  throw new Error("SSE stream ended before the blank line");
}

async function fetchEvent(url: string) {
  const res = await fetch(url);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  if (!res.body) {
    throw new Error("Missing SSE response body");
  }
  const reader = res.body.getReader();
  try {
    return await readEvent(readLines(reader));
  } finally {
    const cancelled = reader.cancel();
    reader.releaseLock();
    await cancelled;
  }
}

async function checkEvents(url: string) {
  const events = await fetch(url);
  expect(await events.text()).toBe("event: tick\nid: 7\nretry: 250\ndata: a\ndata: b\n\n");
  const event = await fetchEvent(url);
  expect(event).toEqual({ event: "tick", data: "a\nb", lastEventId: "7", retry: 250 });
}

function echoSocket(url: string) {
  return new Promise<string[]>((resolve, reject) => {
    const socket = new WebSocket(`${url.replace("http:", "ws:")}/ws`);
    const replies: string[] = [];
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      socket.send("hello 🌍");
      socket.send(new Uint8Array([0, 1, 255]));
    });
    socket.addEventListener("message", ({ data }) => {
      replies.push(typeof data === "string" ? data : new Uint8Array(data).join(","));
      if (replies.length === 2) {
        socket.close(1000, "done");
      }
    });
    socket.addEventListener("close", ({ code, reason }) =>
      resolve([...replies, `${code} ${reason}`]),
    );
    socket.addEventListener("error", () => reject(new Error("WebSocket failed")));
  });
}

async function idleClient(port: number) {
  const socket = createConnection(port, "127.0.0.1");
  socket.write("GET / HTTP/1.1\r\n");
  let wire = "";
  for await (const data of socket) {
    wire += data.toString();
  }
  expect(wire).toStartWith("HTTP/1.1 408 Request Timeout\r\n");
}

async function checkClients(port: number) {
  expect(port).toBeGreaterThan(0);
  const url = `http://127.0.0.1:${port}`;
  await Promise.all([idleClient(port), fetchResponses(url)]);
  await checkEvents(`${url}/events`);
  expect(await echoSocket(url)).toEqual(["hello 🌍", "0,1,255", "1000 done"]);
  const done = await fetch(`${url}/stop`);
  expect(await done.text()).toBe("bye");
}

async function withServer(binary: string, check: (port: number) => Promise<void>) {
  const server = Bun.spawn([binary], { stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  try {
    await check(await readPort(server.stdout));
    expect(await server.exited).toBe(0);
  } finally {
    server.kill();
    expect(await server.stderr.text()).toBe("");
  }
}

const serverSources = ["test/http/posix_net.c", "test/http/server.c"];
const sendTimeoutMs = 200;

test("POSIX loopback serves fetch, SSE and WebSocket clients", async () => {
  await withServer(build("server", "-DPANIO_CORES=2", ...serverSources), checkClients);
}, 30_000);

async function checkSlotReuse(port: number, route: "idle" | "stall") {
  const started = performance.now();
  const socket = createConnection(port, "127.0.0.1");
  try {
    socket.write(`GET /${route} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
    const [headers] = await once(socket, "data");
    socket.pause();
    expect(headers.toString()).toStartWith("HTTP/1.1 200 OK\r\n");
    if (route === "idle") {
      socket.end();
    }
    const done = await fetch(`http://127.0.0.1:${port}/stop`, {
      signal: AbortSignal.timeout(2000),
    });
    expect(await done.text()).toBe("bye");
    if (route === "stall") {
      expect(performance.now() - started).toBeGreaterThanOrEqual(sendTimeoutMs - 1);
    }
  } finally {
    socket.destroy();
  }
}

test("POSIX releases the only slot when an idle stream peer disconnects", async () => {
  const binary = build("idle", "-DSERVER_SLOTS=1", ...serverSources);
  await withServer(binary, (port) => checkSlotReuse(port, "idle"));
}, 30_000);

test("POSIX times out a stalled send and reuses the only slot", async () => {
  const binary = build(
    "stall",
    "-DSERVER_SLOTS=1",
    `-DPANIO_TCP_SEND_TIMEOUT_MS=${sendTimeoutMs}`,
    ...serverSources,
  );
  await withServer(binary, (port) => checkSlotReuse(port, "stall"));
}, 30_000);
