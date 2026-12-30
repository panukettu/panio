import { expect, test } from "bun:test";
import { join } from "node:path";

import { getBoard } from "#boards";
import { compileProject } from "#compiler";

import { type App, compile, execute } from "./c11.ts";

const PRELUDE = `import { board } from "@0xp/panio/board";
import { Button, Channel, DigitalIn, Led, Program, Stepper, log, ms, now, sleep } from "@0xp/panio/std";
const program = new Program(board, {
  state: { count: 0, go: false, xs: [1, 2], pump: { isOn: false, log: [0] } },
  devices: {
    led: new Led(board.pins.LED),
    button: new Button(board.pins.GP15, { pull: "up" }),
    motor: new Stepper(board.pins.GP2, board.pins.GP3),
  },
});
const { state, devices: { led, button, motor } } = program;
const queue = new Channel<number, 4>(4);
`;

async function check(body: string, options: Partial<App> = {}) {
  const app = { board: "pico", source: `${PRELUDE}${body}\n`, ...options } as const;
  const { diagnostics } = await compile(app);
  return diagnostics.map(({ code, message }) => ({ code, message }));
}

function when(condition: string): string {
  return `program.when(${condition}, () => log("met"));`;
}

function watch(read: string, handler = '() => log("changed")'): string {
  return `program.watch(${read}, ${handler});`;
}

function task(body: string): string {
  return `program.spawn(async () => { ${body} });`;
}

test.each([
  ["changes state", when("() => (state.count += 1) > 3"), "changes `state.count`"],
  [
    "changes an array through another name",
    `function first(): boolean { const ys = state.xs; ys[0] = 9; return true; }\n${when("first")}`,
    "changes `ys`",
  ],
  [
    "changes an array that a helper gets",
    `function change(ys: number[]): boolean { ys[0] = 7; return true; }\n${when("() => change(state.xs)")}`,
    "changes `ys`",
  ],
  ["changes an array", when("() => state.xs.reverse().length > 1"), "changes `state.xs`"],
  ["controls a device", when("() => { led.toggle(); return true; }"), "`led.toggle()`"],
  [
    "controls a device in a helper",
    `function flip(): boolean { led.toggle(); return led.isOn(); }\n${when("() => flip()")}`,
    "`led.toggle()`",
  ],
  ["reads the clock", task("await program.until(() => now() > 500);"), "`now()`"],
  ["reads a channel", when("() => queue.isEmpty()"), "`queue.isEmpty`"],
  ["reads the length of a channel", when("() => queue.length > 0"), "`queue.length`"],
  [
    "controls a device that has nothing to read",
    when("() => { motor.stop(); return true; }"),
    "`motor.stop()`: a condition only reads state and devices",
  ],
  [
    "reads what moves without an event",
    when("() => motor.position() > 9"),
    "`motor.position()`: nothing checks a condition again when only that changes",
  ],
])("rejects a condition that %s", async (_, body, message) => {
  expect(await check(body)).toEqual([
    { code: "CONDITION", message: expect.stringContaining(message) },
  ]);
});

test("says that nothing checks the signal strength again", async () => {
  const source = `import { board } from "@0xp/panio/board";
import { Program, Wifi, log } from "@0xp/panio/std";
const wifi = new Wifi(board.wifi);
const program = new Program(board, { devices: { wifi } });
${when("() => wifi.rssi() > -50")}`;
  const message =
    "`wifi.rssi()`: nothing checks a condition again when only that changes; make it `async` to run it again and again as a task";
  expect(await check("", { board: "picow", source })).toEqual([{ code: "CONDITION", message }]);
});

const ROWS = PRELUDE.replace("xs: [1, 2]", "xs: [1, 2], rows: [] as number[][]");

test.each([
  ["a `let`", "let ys = state.xs; ys.push(3);", "ys"],
  ["one of two arrays", "const ys = state.go ? [0] : state.xs; ys[0] = 9;", "ys"],
  ["a `let` that gets it later", "let ys = [0]; if (state.go) ys = state.xs; ys.pop();", "ys"],
  ["an element", "const row = state.rows[0]; if (row) row.push(3);", "row"],
])("rejects a condition that changes a state array through %s", async (_, body, name) => {
  const source = `${ROWS}${when(`() => { ${body} return state.go; }`)}`;
  const message = `this changes \`${name}\`, but a condition only reads state and devices`;
  expect(await check("", { source, heapBytes: 4096 })).toEqual([{ code: "CONDITION", message }]);
});

test.each([
  "let own = [1]; if (state.go) own = [2, 3]; own.push(4); return own.length > 2;",
  "const own = state.go ? [0] : [1, 2]; own[0] = 9; return own.length > 1;",
])("accepts a condition that only changes arrays of its own: %s", async (body) => {
  expect(await check(when(`() => { ${body} }`), { heapBytes: 4096 })).toEqual([]);
});

test.each(["isDone", "() => { return state.go; }"])(
  "rejects %s where `until` needs one expression in place",
  async (condition) => {
    const body = `const isDone = () => state.go;\n${task(`await program.until(${condition});`)}`;
    expect(await check(body)).toEqual([
      { code: "CONDITION", message: expect.stringContaining("`program.until(() => state.go)`") },
    ]);
  },
);

test.each([
  [
    "with parameters",
    `function isHigh(least = 3): boolean { return state.count > least; }\n${when("isHigh")}`,
    "`() => isReady(3)`",
  ],
  [
    "of `until` with parameters",
    task("await program.until((limit = 3) => state.count > limit);"),
    "nothing passes arguments to a condition",
  ],
  [
    "of `until` by another name",
    `const { until } = program;\n${task("await until(() => state.go);")}`,
    "`program.until(...)`",
  ],
])("rejects a condition %s", async (_, body, message) => {
  expect(await check(body)).toEqual([
    { code: "CONDITION", message: expect.stringContaining(message) },
  ]);
});

test("rejects the state of a connection, whose end wakes nothing", async () => {
  const source = `${PRELUDE.replace("Button,", "Button, HttpServer, Wifi,").replace(
    "const program",
    "export const program",
  )}`;
  const { diagnostics } = await compileProject({
    board: getBoard("picow"),
    entry: "src/main.ts",
    projectRoot: join(import.meta.dir, "virtual"),
    http: { prefix: "/api", routeFiles: ["live.ts"], assets: [] },
    virtualFiles: {
      "src/main.ts": source.replace(
        "devices: {",
        "devices: { wifi: new Wifi(board.wifi), server: new HttpServer(board.wifi),",
      ),
      "src/api/live.ts": `import type { WsSocket } from "@0xp/panio/std";
        import { program } from "../main.ts";
        export async function WS(socket: WsSocket) {
          await program.until(() => !socket.isOpen());
        }`,
    },
  });
  expect(diagnostics.filter(({ code }) => code === "CONDITION")).toMatchObject([
    { file: "src/api/live.ts", message: expect.stringContaining("`socket.isOpen()`") },
  ]);
});

test("a loop in a condition is told to return, not to wait", async () => {
  const body = `function ready(): boolean { while (!state.go) {} return true; }
    ${when("ready")}
    ${task("await program.until(() => ready());")}
    program.every(ms(10), () => { state.go = true; });`;
  expect(await check(body)).toEqual([
    { code: "BLOCKING_LOOP", message: expect.stringContaining("return what this loop waits for") },
  ]);
});

test("inputs that only conditions read take no event slots", async () => {
  const pins = Array.from({ length: 13 }, (_, index) => `GP${index}`);
  const inputs = pins.map((pin) => `${pin}: new DigitalIn(board.pins.${pin}, { pull: "up" })`);
  const source = `import { board } from "@0xp/panio/board";
import { DigitalIn, Program, log } from "@0xp/panio/std";
const program = new Program(board, { devices: { ${inputs.join(", ")},
  ${Array.from({ length: 7 }, (_, index) => `b${index}: new DigitalIn(board.pins.GP${index + 13}, { pull: "up" })`).join(", ")} } });
const { devices: d } = program;
program.when(() => ${[...pins.map((pin) => `d.${pin}`), ...Array.from({ length: 7 }, (_, index) => `d.b${index}`)].map((name) => `${name}.read()`).join(" && ")}, () => log("all"));`;
  expect((await compile({ board: "pico", source })).diagnostics).toEqual([]);
});

test("rejects `until` without `await`, and `when` inside a function", async () => {
  const body = `${task("program.until(() => state.go);")}\n${task(when("() => state.go"))}`;
  const codes = (await check(body)).map(({ code }) => code);
  expect(codes).toEqual(["FLOATING_PROMISE", "PROGRAM_SHAPE"]);
});

test("a condition cannot keep an array that another task replaces", async () => {
  const body = `${task("const old = state.xs; await program.until(() => old[0] === 4);")}
    ${task("await sleep(ms(5)); state.xs = [4, 5];")}`;
  expect(await check(body)).toEqual([
    { code: "ARRAY_REPLACED", message: expect.stringContaining("`program.state.xs`") },
  ]);
});

test("accepts devices that report their changes, helpers and local variables", async () => {
  const body = `
    const isBusy = (): boolean => state.count > 3 || button.isPressed();
    program.when(isBusy, async () => { await sleep(ms(5)); led.off(); });
    function isLate(): boolean { const own = { n: 1 }; own.n += state.count; return own.n > 9; }
    program.when(isLate, () => log("late"));
    async function reach(limit: number): Promise<boolean> {
      let tries = 0;
      while (tries < 3) {
        tries += 1;
        const met = await program.until(() => state.count >= limit + tries, { timeout: ms(limit * 10) });
        if (met.ok) return true;
      }
      return false;
    }
    ${task("if (await reach(5)) led.on();")}`;
  expect(await check(body)).toEqual([]);
});

test.each([
  [
    "writes",
    watch("() => (state.count += 1)"),
    "changes `state.count`, but a watched function only",
  ],
  [
    "reads the clock",
    watch("() => now() > 500"),
    "`now()`: nothing checks a watched function again",
  ],
  ["reads a channel", watch("() => queue.isEmpty()"), "a watched function cannot wait"],
  [
    "has parameters",
    `function twice(count = 3): number { return count * 2; }\n${watch("twice")}`,
    "nothing passes arguments to a watched function",
  ],
])("rejects a watched function that %s", async (_, body, message) => {
  expect(await check(body)).toEqual([
    { code: "CONDITION", message: expect.stringContaining(message) },
  ]);
});

test.each([
  ["an array", watch("() => program.state.xs"), '`program.watch("xs", ...)`'],
  ["an array in an object", watch("() => state.pump.log"), "move it out of its object"],
  ["an array of its own", watch("() => state.xs.slice(1)"), "a boolean, a number or a string"],
  ["a value that can be missing", watch("() => state.xs[0]"), "a boolean, a number or a string"],
  ["an object", watch('"pump"'), "`program.watch(() => program.state.pump.<name>, ...)`"],
])("tells what to watch instead of %s", async (_, body, advice) => {
  expect(await check(body)).toContainEqual({
    code: "PROGRAM_SHAPE",
    message: expect.stringContaining(advice),
  });
});

test.each(["() => program.state.count", "() => { return state.count; }"])(
  "%s is checked for cycles like a watcher of the field",
  async (read) => {
    expect(await check(watch(read, "(count) => { state.count = count + 1; }"))).toEqual([
      { code: "WATCH_CYCLE", message: expect.stringContaining("`count`") },
    ]);
  },
);

test("the table of watched fields does not limit watched functions", async () => {
  const watchers = Array.from({ length: 40 }, (_, at) => watch(`() => state.count > ${at}`));
  expect(await check(watchers.join("\n"))).toEqual([]);
});

test("an async watcher keeps the literals that it gets as strings", async () => {
  const log = await execute({
    harness: "test/compiler/array-heap.c",
    board: "pico",
    heapBytes: 4096,
    source: `import { board } from "@0xp/panio/board";
import { Program, log, ms, sleep } from "@0xp/panio/std";
const program = new Program(board, {
  state: { go: false, mode: "idle" as "idle" | "run", built: "" as string },
});
const { state } = program;
program.watch("mode", async (mode: string, prev: string) => {
  await sleep(ms(5));
  state.built = prev + "->" + mode;
  log(\`\${state.built} \`);
});
program.watch(() => (state.go ? "on" : "off"), async (value: string, prev: string) => {
  await sleep(ms(9));
  log(\`\${prev}->\${value} \`);
});
program.spawn(async () => {
  for (let i = 0; i < 2; i++) {
    state.go = !state.go;
    state.mode = state.go ? "run" : "idle";
    await sleep(ms(20));
  }
  state.built = "";
});`,
  });
  expect(log).toBe("idle->run off->on run->idle on->off ");
});

function withText(read: string): string {
  return `import { board } from "@0xp/panio/board";
import { Ble, Program, log } from "@0xp/panio/std";
const mode = { uuid: "2a19", type: "text", write: true } as const;
const ble = new Ble(board.ble, { name: "x", service: "180f", characteristics: { mode } });
const program = new Program(board, {
  state: { go: false, name: "idle" as string },
  devices: { ble },
});
const { state } = program;
const { mode: text } = ble.chars;
const same = (value: string): string => value;
program.watch(() => ${read}, (value, prev) => log(\`\${prev}->\${value} \`));
program.spawn(async () => {
  const started = await ble.startAdvertising();
  if (!started.ok) log(started.error);
});`;
}

test.each([
  "text.get()",
  "{ let kept = state.name; if (state.go) kept = text.get(); return kept; }",
  "same(text.get())",
  '{ const pair = { a: text.get(), b: "b" }; return pair.a; }',
])(
  "without a heap, a watched function cannot give the text of a characteristic: %s",
  async (read) => {
    expect(await check("", { board: "esp32-c3", source: withText(read) })).toEqual([
      { code: "BORROWED_TEXT", message: expect.stringContaining("set `memory.heap`") },
    ]);
  },
);

test.each([
  '{ const kept = text.get(); return kept === "on"; }',
  '{ const kept = text.get(); return kept === "on" ? state.name : "off"; }',
])("a watched function can compare the text of a characteristic: %s", async (read) => {
  expect(await check("", { board: "esp32-c3", source: withText(read) })).toEqual([]);
});

test("with a heap, a watched text keeps its previous value", async () => {
  await execute({
    harness: "test/compiler/conditions-ble.c",
    board: "esp32-c3",
    heapBytes: 4096,
    source: withText("text.get()"),
  });
});
