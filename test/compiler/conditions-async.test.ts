import { expect, mock, test } from "bun:test";
import { join } from "node:path";

import type { DiagnosticCode } from "#compiler";

import { MockHal, createBoard } from "../std/mock-hal.ts";
import { type App, compile, execute } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import { AnalogInput, Channel, Led, Program, Uart, log, ms, now, sleep } from "@0xp/panio/std";
import type { PollOptions } from "@0xp/panio/std/core";
const program = new Program(board, {
  state: { count: 0, xs: [1, 2] },
  devices: {
    led: new Led(board.pins.LED),
    pot: new AnalogInput(board.pins.GP26),
    serial: new Uart(board.uart1, { tx: board.pins.GP4, rx: board.pins.GP5, baud: 9600 }),
  },
});
const { state, devices: { led, pot, serial } } = program;
const queue = new Channel<number, 4>(4);
const isHigh = async (): Promise<boolean> => (await pot.readRatio()) > 0.8;
`;

async function check(body: string, options: Partial<App> = {}) {
  const app = { board: "pico", source: `${PRELUDE}${body}\n`, ...options } as const;
  const { diagnostics } = await compile(app);
  return diagnostics.map(({ code, message }) => ({ code, message }));
}

function when(condition: string, options = ""): string {
  return `program.when(${condition}, () => log("met")${options});`;
}

function watch(read: string, options = ""): string {
  return `program.watch(${read}, () => log("changed")${options});`;
}

async function simulate(path: string): Promise<string> {
  const simulator = new MockHal();
  await mock.module("@0xp/panio/board", () => ({ board: createBoard(simulator.hal, 2) }));
  await import(path);
  await simulator.advance(2000);
  return simulator.logs.join("");
}

test("runs async functions with a pause, in C as in the simulator", async () => {
  const path = join(import.meta.dir, "conditions-async.ts");
  const main = await Bun.file(path).text();
  const source = main.slice(main.indexOf("\n"));
  const lines = await execute({ harness: "test/compiler/arrays.c", board: "pico", source });
  expect(await simulate(path)).toBe(lines);
  expect(lines.split("\n")).toEqual([
    "5 even",
    "60 start 0 -> 1",
    "69 fast total 1 -> 3",
    "82 even",
    "100 begun false -> true",
    "100 few -> many",
    "102 fast total 3 -> 7",
    "106 total 1 -> 7",
    "110 slow 0 -> 3",
    "112 end 1",
    "112 start 1 -> 3",
    "164 end 3",
    "455 read 3 times",
    "500 level 2 -> NaN",
    "550 level NaN -> Infinity",
    "580 level Infinity -> -Infinity",
    "",
  ]);
});

test("watches a sensor and sleeps in between", async () => {
  await execute({
    harness: "test/compiler/conditions-async.c",
    board: "pico",
    source: `${PRELUDE}
program.when(isHigh, async () => log("high "), { interval: ms(20) });
program.watch(
  async () => Math.round((await pot.readRatio()) * 10),
  (step, prev) => log(\`\${prev}->\${step} \`),
);`,
  });
});

test("with a heap, async functions and their handlers keep the texts that they build", async () => {
  const log = await execute({
    harness: "test/compiler/array-heap.c",
    board: "pico",
    heapBytes: 4096,
    source: `import { board } from "@0xp/panio/board";
import { Program, log, ms, sleep } from "@0xp/panio/std";
const program = new Program(board, { state: { count: 0 } });
const { state } = program;
async function label(): Promise<string> {
  const text = \`no. \${state.count}\`;
  await sleep(ms(1));
  return state.count < 4 ? text : "";
}
program.watch(label, (text, prev) => log(\`\${prev} -> \${text}, \`), { interval: ms(5) });
program.watch(label, async (text, prev) => {
  await sleep(ms(32));
  log(\`\${prev} => \${text}, \`);
}, { interval: ms(5) });
program.spawn(async () => {
  for (let i = 0; i < 4; i++) {
    await sleep(ms(23));
    state.count += 1;
  }
});`,
  });
  expect(log).toBe(
    "no. 0 -> no. 1, no. 1 -> no. 2, no. 0 => no. 1, no. 2 -> no. 3, no. 1 => no. 2, no. 3 -> , no. 2 => no. 3, no. 3 => , ",
  );
});

test.each([
  ["an async function", when("async () => (await pot.readRatio()) > 0.8")],
  ["a function that returns a promise", watch("() => pot.readRatio()")],
  ["the name of an async function", when("isHigh")],
  ["a function that never waits", watch("async () => state.count", ", { interval: ms(20) }")],
  [
    "a function that does more than reading",
    when("async () => { state.count += 1; led.toggle(); return now() > 500 && queue.isEmpty(); }"),
  ],
  [
    "a handler that writes what is watched, which the pause slows down",
    "program.watch(async () => state.count, (count) => { state.count = count + 1; });",
  ],
  ["empty options", when("isHigh", ", {}")],
  ["options that are `undefined`", when("isHigh", ", undefined")],
  [
    "options with a name and no interval",
    `const options: PollOptions = {};\n${watch("isHigh", ", options")}`,
  ],
  ["options with a name", `const options = { interval: ms(20) };\n${when("isHigh", ", options")}`],
])("accepts %s", async (_, body) => {
  expect(await check(body)).toEqual([]);
});

test.each<[name: string, body: string, code: DiagnosticCode, message: string]>([
  [
    "an interval that is not constant",
    when("isHigh", ", { interval: ms(state.count) }"),
    "NOT_CONSTANT",
    "`ms(500)`",
  ],
  ["no interval", when("isHigh", ", { interval: ms(0) }"), "DURATION_RANGE", "1.."],
  [
    "options that are not in place",
    `const base = { interval: ms(20) };\n${when("isHigh", ", { ...base }")}`,
    "PROGRAM_SHAPE",
    "`{ interval: ms(20) }`",
  ],
  ["an array", watch("async () => state.xs"), "PROGRAM_SHAPE", '`program.watch("xs", ...)`'],
  [
    "parameters",
    `async function above(least = 3): Promise<boolean> { return state.count > least; }\n${when("above")}`,
    "CONDITION",
    "nothing passes arguments",
  ],
  [
    "a text that the next one replaces",
    watch(
      'async () => { const line = await serial.readLine(); return line.ok ? line.value : ""; }',
    ),
    "BORROWED_TEXT",
    "set `memory.heap`",
  ],
  [
    "a function and a handler that wait for one channel",
    `program.watch(async () => await queue.recv(), async () => { await queue.recv(); });`,
    "CHANNEL_SPSC",
    "only one task",
  ],
  [
    "a device of the other core",
    `${when("isHigh")}\nprogram.spawn1(async () => { log(\`\${await pot.read()}\`); });`,
    "CROSS_CORE_DEVICE",
    "`pot`",
  ],
])("rejects %s", async (_, body, code, message) => {
  const found = await check(body);
  const own = found.filter((diagnostic) => !diagnostic.code.startsWith("TS"));
  expect(own).toEqual([{ code, message: expect.stringContaining(message) }]);
});

test.each([
  ["watch", watch("() => state.count", ", { interval: ms(20) }")],
  ["when", when("() => state.count > 3", ", { interval: ms(20) }")],
])("rejects an interval for a `%s` that is checked after every change", async (_, body) => {
  expect(await check(body)).toContainEqual({
    code: "PROGRAM_SHAPE",
    message: expect.stringContaining("only an async function has an `interval`"),
  });
});

test.each(["async () => await isHigh()", "() => isHigh()", "isHigh"])(
  "tells to wait for %s in a loop instead of with `until`",
  async (condition) => {
    const found = await check(`program.spawn(async () => { await program.until(${condition}); });`);
    const own = found.filter(({ code }) => !code.startsWith("TS"));
    expect(own).toEqual([
      { code: "CONDITION", message: expect.stringContaining("await sleep(ms(100))") },
    ]);
  },
);

const RADIO_TEXTS = [
  "return wifi.ip();",
  "return wifi.isConnected() ? wifi.apIp() : wifi.ip();",
  'const joined = await wifi.connect("net", "password"); return joined.ok ? joined.value.ip : "";',
  'const ap = await wifi.startAp("net", "password"); return ap.ok ? ap.value.ip : "";',
  'const ap = await wifi.startAp(wifi.ip(), "password"); return ap.ok ? ap.value.ssid : "";',
  'const response = await wifi.httpGet("http://x.com"); return response.ok ? response.value.body : "";',
  'const response = await wifi.httpPost("http://x.com", ""); return response.ok ? response.value.body : "";',
];

function watchRadio(body: string): string {
  return `import { board } from "@0xp/panio/board";
import { Program, Wifi, log, ms, sleep } from "@0xp/panio/std";
const program = new Program(board, { devices: { wifi: new Wifi(board.wifi) } });
const { wifi } = program.devices;
program.watch(async () => { ${body} }, async (text, prev) => {
  await sleep(ms(5));
  log(\`\${prev}->\${text}\`);
}, { interval: ms(20) });`;
}

test.each(RADIO_TEXTS)("with a heap, watches a text that the radio replaces: %s", async (body) => {
  const log = await execute({
    harness: "test/compiler/conditions-wifi.c",
    board: "picow",
    heapBytes: 4096,
    spies: ["wifi_ip", "wifi_ap_ip"],
    source: watchRadio(body),
  });
  expect(log).toBe("10.0.0.1->10.0.0.2");
});

test.each(RADIO_TEXTS)(
  "without a heap, rejects a text that the radio replaces: %s",
  async (body) => {
    const found = await check("", { board: "picow", source: watchRadio(body) });
    expect(found.filter(({ code }) => code !== "DEVICE_NOT_STARTED")).toEqual([
      { code: "BORROWED_TEXT", message: expect.stringContaining("set `memory.heap`") },
    ]);
  },
);

test.each([
  ["watch", watch("() => pot.readRatio() > 0.5")],
  ["when", when("() => pot.readRatio() > 0.5")],
])("a `%s` that misses an `await` is told to become async", async (_, body) => {
  expect(await check(body)).toContainEqual({
    code: "CONDITION",
    message: expect.stringContaining("cannot wait; make it `async`"),
  });
});

test("counts async functions as tasks, but not other conditions", async () => {
  const conditions = Array.from({ length: 17 }, (_, at) => `state.count > ${at}`);
  expect(await check(conditions.map((test) => when(`() => ${test}`)).join("\n"))).toEqual([]);
  expect(await check(conditions.map((test) => when(`async () => ${test}`)).join("\n"))).toEqual([
    { code: "LIMIT_EXCEEDED", message: expect.stringContaining("17 tasks") },
  ]);
});
