import { expect, mock, test } from "bun:test";
import { join } from "node:path";

import { MockHal, createBoard } from "../std/mock-hal.ts";
import { compile, execute } from "./c11.ts";

const SCRIPT = join(import.meta.dir, "nested-state.ts");

const IMPORTS = `import { board } from "@0xp/panio/board";
import { Program, log, ms, sleep } from "@0xp/panio/std";
import { Response } from "@0xp/panio/std/http";
`;

async function runInBun(): Promise<string> {
  const simulator = new MockHal();
  const board = createBoard(simulator.hal, 1);
  await mock.module("@0xp/panio/board", () => ({ board }));
  await import(SCRIPT);
  await simulator.advance(2000);
  return simulator.logs.join("");
}

async function check(source: string, files: Readonly<Record<string, string>> = {}) {
  const app = { board: "pico", source: `${IMPORTS}${source}\n`, files } as const;
  const { diagnostics } = await compile(app);
  return diagnostics.map(({ code, message }) => ({ code, message }));
}

function withState(state: string): string {
  return `const program = new Program(board, { state: { ${state} } });`;
}

test("runs in C as in JavaScript, with and without a heap", async () => {
  const text = await Bun.file(SCRIPT).text();
  const app = { board: "pico", source: text.slice(text.indexOf("\n")) } as const;
  const harness = "test/compiler/language.c";
  const [expected, plain, onHeap] = await Promise.all([
    runInBun(),
    execute({ ...app, harness }),
    execute({ ...app, harness, heapBytes: 4096 }),
  ]);
  expect(plain.split("\n")).toEqual(expected.split("\n"));
  expect(onHeap.split("\n")).toEqual(expected.split("\n"));
});

test("a write on one core wakes conditions on the other", async () => {
  await execute({
    harness: "test/compiler/conditions-dual.c",
    board: "pico",
    defines: { PANIO_CORES: "2" },
    source: `${IMPORTS}${withState("link: { go: false, core1: { done: false } }")}
      const { core1 } = program.state.link;
      program.spawn1(async () => {
        await program.until(() => program.state.link.go);
        core1.done = true;
      });
      program.spawn(async () => {
        await sleep(ms(5));
        program.state.link.go = true;
      });
      program.when(() => core1.done, () => log("done "));`,
  });
});

const VALUE = "is a group of state fields, not a value; read its fields one by one";
const REPLACED =
  "is a group of state fields, which cannot be replaced; assign its fields one by one";

test.each([
  ["replaced", "state.led = { isOn: true, blink: { count: 1 } };", `\`state.led\` ${REPLACED}`],
  [
    "replaced under another name",
    "const { led } = state; led.blink = { count: 1 };",
    `\`led.blink\` ${REPLACED}`,
  ],
  ["passed to a function", "isLit(state.led);", `\`state.led\` ${VALUE}`],
  ["spread", "const copy = { ...state.led.blink };", `\`state.led.blink\` ${VALUE}`],
  ["logged", "log(`${state.led}`);", `\`state.led\` ${VALUE}`],
  ["sent as JSON", "Response.json(state.led);", `\`state.led\` ${VALUE}`],
  ["put in an object", "const { led } = state; const o = { led };", `\`led\` ${VALUE}`],
  ["held by a `let`", "let led = state.led;", `\`state.led\` ${VALUE}`],
  ["taken by the pattern of a `let`", "let { led } = state;", `\`led\` ${VALUE}`],
  ["taken as a rest", "const { isOn, ...rest } = state.led;", `\`...rest\` ${VALUE}`],
  [
    "taken as the rest of the state",
    "const { led, ...rest } = program.state;",
    `\`...rest\` ${VALUE}`,
  ],
])("rejects a group that is %s", async (_, body, message) => {
  const source = `${withState("led: { isOn: true, blink: { count: 0 } }")}
    const { state } = program;
    const isLit = ({ isOn }: { isOn: boolean }): boolean => isOn;
    program.spawn(async () => { ${body} });`;
  expect(await check(source)).toEqual([{ code: "UNSUPPORTED", message }]);
});

const LET_ARRAY =
  "declare arrays with `const`; their elements can still change. A `let` needs `memory.heap` in panio.config.ts";

test.each([
  ["in a `let`", "let xs = state.log.xs; xs[0] = 1;", LET_ARRAY],
  ["in the pattern of a `let`", "let { xs } = state.log; xs[0] = 1;", LET_ARRAY],
  [
    "that a pattern takes apart",
    "const { log: { xs: { length } } } = state; log(`${length}`);",
    "`xs: { length }` takes a value apart; destructure only `xs` here, and read from that",
  ],
])("rejects a state array %s", async (_, body, message) => {
  const source = `${withState("log: { xs: [1, 2] }")}
    const { state } = program;
    program.spawn(async () => { ${body} });`;
  expect(await check(source)).toEqual([{ code: "UNSUPPORTED", message }]);
});

test("messages name an array of the state with its path", async () => {
  const source = `${withState("log: { xs: [1, 2] }")}
    const { xs } = program.state.log;
    program.every(ms(5), () => { xs[0] = 2; });
    program.spawn1(async () => { log(\`\${xs[0]!}\`); });`;
  const message = "both cores use `log.xs`, which changes; send its values through a `Channel`";
  expect(await check(source)).toEqual([{ code: "CROSS_CORE_ARRAY", message }]);
});

const LISTED = "state fields must be listed individually";

test.each([
  ["a method", withState("led: { isOn: true, toggle() {} }"), LISTED],
  ["a getter", withState("led: { get isOn() { return true; } }"), LISTED],
  [
    "an object that has a name",
    `const led = { isOn: true };\n${withState("led")}`,
    "write the object here; a variable would be a second name for the same object",
  ],
  [
    "two fields with one path",
    withState('"led.isOn": 1, led: { isOn: true }'),
    "another state field is called `led.isOn` too",
  ],
])("rejects state with %s", async (_, source, message) => {
  expect(await check(source)).toEqual([{ code: "STATE_TYPE", message }]);
});

const INITIAL = "{ led: { isOn: true }, count: 1 }";

function initialError(name: string, instead: string) {
  const message = `\`${name}\` only holds the initial values; use \`${instead}\``;
  return { code: "STATE_TYPE", message } as const;
}

test.each([
  ["read", "log(`${state.count}`);", "app.state.count"],
  ["written", "state.led.isOn = false;", "app.state.led.isOn"],
  ["taken apart", "const { led } = state; led.isOn = false;", "app.state"],
  ["the source of a part", "const { isOn } = state.led; log(`${isOn}`);", "app.state.led"],
  ["given another name", "const live = state; live.count += 1;", "app.state"],
])("rejects an initial state that is %s", async (_, body, instead) => {
  const source = `const state = ${INITIAL};
    const app = new Program(board, { state });
    app.spawn(async () => { ${body} });`;
  expect(await check(source)).toEqual([initialError("state", instead)]);
});

test.each([
  ["another name", `const first = ${INITIAL};`, "{ state: first as typeof first }", "first"],
  ["a second name", `const a = ${INITIAL}; const b = a;`, "{ state: b }", "b"],
  ["a config", `const config = { state: ${INITIAL} };`, "config", "config.state"],
])("rejects an initial state that has %s", async (_, declared, config, name) => {
  const source = `${declared}
    const program = new Program(board, ${config});
    program.spawn(async () => { ${name}.count = 5; });`;
  expect(await check(source)).toEqual([initialError(name, "program.state.count")]);
});

test("accepts the live state under the name of the initial one, and the type of that", async () => {
  const source = `const state = ${INITIAL};
    type State = typeof state;
    export const program = new Program(board, { state });
    const isLit = (led: typeof state.led): boolean => led.isOn;
    program.every(ms(5), () => {
      const { state } = program;
      const count: State["count"] = state.count;
      state.led.isOn = isLit({ isOn: count > 1 });
    });`;
  const files = {
    "live.ts": `import { program } from "./main.ts";
      const { state } = program;
      export function step(): void { state.count += 1; }`,
  };
  const main = `import { step } from "./live.ts";\n${source}\nprogram.every(ms(9), () => step());`;
  expect(await check(main, files)).toEqual([]);
});

test("rejects an initial state that another module uses", async () => {
  const source = `import { step } from "./step.ts";
    export const state = ${INITIAL};
    const program = new Program(board, { state });
    program.every(ms(5), () => step());`;
  const step = `import { state as first } from "./main.ts";
    export function step(): void { first.count += 1; }`;
  expect(await check(source, { "step.ts": step })).toEqual([
    initialError("first", "program.state.count"),
  ]);
});

const ARRAYS = "{ xs: [1, 2], log: { xs: [3] } }";

test.each([
  ["a variable", `const state = ${ARRAYS};`, "{ state }"],
  ["a variable for the config", `const state = ${ARRAYS}; const config = { state };`, "config"],
])("compiles arrays of a state in %s like those written in place", async (_, declared, config) => {
  const build = async (names: string, argument: string, heapBytes: number) => {
    const source = `${IMPORTS}${names} const program = new Program(board, ${argument});
      program.watch("xs", (xs) => log(\`\${xs.length}\`));
      program.spawn(async () => { program.state.xs.push(5); program.state.log.xs[0] = 4; });`;
    const app = { board: "pico", source, ...(heapBytes > 0 && { heapBytes }) } as const;
    const { diagnostics, output } = await compile(app);
    return { diagnostics, output };
  };
  for (const heapBytes of [0, 4096]) {
    const inPlace = await build("", `{ state: ${ARRAYS} }`, heapBytes);
    expect(inPlace.output).toBeDefined();
    expect(await build(declared, config, heapBytes)).toEqual(inPlace);
  }
});

test("rejects an array with a name of its own in a state that has one too", async () => {
  const source = `const xs = [1];
    const state = { xs };
    const program = new Program(board, { state });`;
  const message = "write the array here; a variable would be a second name for the same array";
  expect(await check(source)).toEqual([{ code: "STATE_TYPE", message }]);
});

test("rejects an initial state in a `let`", async () => {
  const source = `let state = { count: 1 };
    const program = new Program(board, { state });
    program.spawn(async () => { log(\`\${program.state.count}\`); });`;
  const message = "the initial state must be an object literal, or a `const` that holds one";
  expect(await check(source)).toEqual([{ code: "STATE_TYPE", message }]);
});

test("a `let` does not capture the state fields that share its name", async () => {
  const source = `let count = 1;
    ${withState("count: 2")}
    program.spawn(async () => { log(\`\${program.state.count}\`); });`;
  expect(await check(source)).toEqual([]);
});
