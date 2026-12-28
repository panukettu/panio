import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { type SimRunner, startSimProject } from "@0xp/panio/hal-sim";

import { execute } from "../compiler/c11.ts";

/** Sends packets to itself, so that it runs without a network. */
const APP = `import { board } from "@0xp/panio/board";
import { type Duration, Program, UdpSocket, Wifi, log, ms, sleep } from "@0xp/panio/std";
import type { u16, u8 } from "@0xp/panio/hal";

const LOCAL = "127.0.0.1";
const PORT = 7001;
const PRESET: readonly u8[] = [1, 2, 255];
const LONG: readonly u8[] = [1, 2, 3, 4, 5, 6, 7, 8];
const wifi = new Wifi(board.wifi);
const program = new Program(board, {
  state: { seen: [9, 9, 9, 9] as u8[], isWaiting: false },
  devices: {
    wifi,
    a: new UdpSocket(wifi, { port: PORT, maxPacketSize: 6, queueDepth: 2 }),
    b: new UdpSocket(board.wifi, { maxPacketSize: 8 }),
  },
});
const { a, b } = program.devices;

async function receive(into: u8[], timeout?: Duration): Promise<void> {
  const got = await a.recv(into, timeout);
  if (got.ok) log(\`\${got.value.ip} \${got.value.port === b.port()} \${got.value.length} \`);
  else log(got.error);
  log(\`[\${into.join(",")}];\`);
}

async function poll(into: u8[], timeout: Duration = ms(0)): Promise<void> {
  const got = await a.recv(into, timeout);
  log(got.ok ? "ready" : got.error);
  log(\`[\${into.join(",")}];\`);
}

async function send(ip: string, port: u16, data: readonly u8[]): Promise<void> {
  const sent = await b.send(ip, port, data);
  log(sent.ok ? "sent" : sent.error);
  log(";");
}

async function open(): Promise<void> {
  wifi.setPowerSave(false);
  log(\`\${a.isOpen()} \${a.port()};\`);
  await receive([0]);
  await send(LOCAL, PORT, PRESET);
  const first = a.bind();
  if (first.ok) log(\`port \${first.value};\`);
  const second = a.bind();
  if (!second.ok) log(\`\${second.error};\`);
  log(b.bind().ok ? "bound;" : "unbound;");
  log(\`\${a.isOpen()} \${a.port()} \${b.port() > 0};\`);
}

async function misuse(): Promise<void> {
  for (const ip of ["", "1.2.3", "256.1.1.1", "localhost", "127.0.0.1 ", "127.0.0.123456789"]) {
    await send(ip, PORT, PRESET);
  }
  await send(LOCAL, 0, PRESET);
  await send(LOCAL, PORT, [...LONG, 9]);
  await poll([0]);
  await receive([0], ms(5));
  await receive([0], ms(0));
  await receive([0], a.isOpen() ? ms(0) : ms(5));
}

async function exchange(): Promise<void> {
  const own: u8[] = [];
  own.push(7);
  await send(LOCAL, PORT, PRESET);
  await receive([0, 0, 0, 4]);
  const sent = await b.send(\`127.0.0.\${own.length}\`, PORT, own);
  log(sent.ok ? "sent;" : "failed;");
  await receive(own, undefined);
  await send(LOCAL, PORT, []);
  await receive(own);
  await send(LOCAL, PORT, PRESET);
  await receive([0, 0]);
  await send(LOCAL, PORT, LONG);
  await receive([0, 0, 0, 0, 0, 0, 0, 0]);
  await send(LOCAL, PORT, PRESET);
  await receive([]);
  for (const byte of PRESET) await send(LOCAL, PORT, [byte]);
  for (const _ of PRESET) await poll([0]);
}

program.watch("seen", (seen) => log(\`seen \${seen.join(",")};\`));

program.spawn(async () => {
  await open();
  await misuse();
  await exchange();
  program.state.isWaiting = true;
  await receive(program.state.seen);
  await receive(program.state.seen);
  const last = a.bind();
  log(last.ok ? "reopened;" : "stuck;");
  await poll([0]);
  log("done;");
});

program.spawn(async () => {
  while (!program.state.isWaiting) await sleep(ms(1));
  await sleep(ms(10));
  await receive([3]);
  await send(LOCAL, PORT, PRESET);
  await sleep(ms(20));
  a.close();
  log(\`\${a.isOpen()} \${a.port()};\`);
});
`;

const EXPECTED = [
  ...["false 0", "closed[0]", "closed", "port 7001", "busy", "bound", "true 7001 true"],
  ...Array.from({ length: 7 }, () => "invalid_addr"),
  ...["buffer_overflow", ...Array.from({ length: 4 }, () => "timeout[0]")],
  ...["sent", "127.0.0.1 true 3 [1,2,255,4]", "sent", "127.0.0.1 true 1 [7]"],
  ...["sent", "127.0.0.1 true 0 [7]", "sent", "buffer_overflow[1,2]"],
  ...["sent", "buffer_overflow[1,2,3,4,5,6,0,0]", "sent", "buffer_overflow[]"],
  ...["sent", "sent", "sent", "ready[1]", "ready[2]", "timeout[0]"],
  ...["busy[3]", "127.0.0.1 true 3 [1,2,255,9]", "sent", "seen 1,2,255,9"],
  ...["false 0", "closed[1,2,255,9]", "reopened", "timeout[0]", "done"],
];

const DEADLINE_MS = 3000;
let projectRoot: string;

beforeAll(async () => {
  projectRoot = await mkdtemp(path.join(import.meta.dir, "project-"));
  const config = `import { defineConfig } from "@0xp/panio";
    export default defineConfig({ board: "esp32-c6" });`;
  await Bun.write(path.join(projectRoot, "panio.config.ts"), config);
  await Bun.write(path.join(projectRoot, "src/main.ts"), APP);
});

afterAll(async () => rm(projectRoot, { recursive: true }));

function linesOf(log: string): readonly string[] {
  return log.split(";").slice(0, -1);
}

async function simulate(): Promise<readonly string[]> {
  const logs: string[] = [];
  const runner: SimRunner = await startSimProject({
    projectRoot,
    watch: false,
    onMessage: (message) => {
      if (message.type === "uart_log") {
        logs.push(message.message.replace(/\r?\n$/u, ""));
      }
    },
  });
  const deadline = performance.now() + DEADLINE_MS;
  while (!logs.includes("done;") && performance.now() < deadline) {
    await Bun.sleep(2);
  }
  await runner.stop();
  return linesOf(logs.join(""));
}

test("the simulator exchanges packets", async () => {
  expect(await simulate()).toEqual(EXPECTED);
});

test.each([undefined, 4096])("compiled C11 does the same (heap: %p)", async (heapBytes) => {
  const log = await execute({
    board: "esp32-c6",
    source: APP,
    harness: "test/compiler/stash-returned.c",
    ...(heapBytes !== undefined && { heapBytes }),
  });
  expect(linesOf(log)).toEqual(EXPECTED);
});
