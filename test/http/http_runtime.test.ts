import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";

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
  outDir = await mkdtemp(join(import.meta.dir, ".build-"));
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
  const events = await fetch(`${url}/events`);
  expect(events.headers.get("content-type")).toBe("text/event-stream");
  expect(await events.text()).toBe("event: tick\nid: 7\nretry: 250\ndata: a\ndata: b\n\n");
}

function eventSource(url: string) {
  const script = `
    import { EventSource } from "eventsource@4.0.0";
    const source = new EventSource(process.argv.at(-1));
    source.addEventListener("tick", ({ data, lastEventId }) => {
      console.log(JSON.stringify({ data, lastEventId }));
      source.close();
    });
    source.addEventListener("error", () => { throw new Error("SSE failed"); });
  `;
  const result = run([process.execPath, "--install=force", "-e", script, `${url}/events`]);
  expect(JSON.parse(result)).toEqual({ data: "a\nb", lastEventId: "7" });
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

test("POSIX loopback serves fetch, EventSource and WebSocket clients", async () => {
  const binary = build("server", "-DPANIO_CORES=2", "test/http/posix_net.c", "test/http/server.c");
  const server = Bun.spawn([binary], { stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  try {
    const { value } = await server.stdout.getReader().read();
    const port = Number(new TextDecoder().decode(value));
    expect(port).toBeGreaterThan(0);
    const url = `http://127.0.0.1:${port}`;
    await Promise.all([idleClient(port), fetchResponses(url)]);
    eventSource(url);
    expect(await echoSocket(url)).toEqual(["hello 🌍", "0,1,255", "1000 done"]);
    const done = await fetch(`${url}/stop`);
    expect(await done.text()).toBe("bye");
    expect(await server.exited).toBe(0);
  } finally {
    server.kill();
    expect(await server.stderr.text()).toBe("");
  }
}, 30_000);
