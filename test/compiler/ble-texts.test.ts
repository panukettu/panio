import { expect, test } from "bun:test";

import { compile, execute } from "./c11.ts";

const HARNESS = "test/compiler/ble-texts.c";

function app(body: string): string {
  return `import { board } from "@0xp/panio/board";
import { Ble, Channel, Program, log, ms, sleep } from "@0xp/panio/std";
const text = { uuid: "ff01", type: "text", write: true } as const;
const other = { uuid: "ff02", type: "text", write: true } as const;
const ble = new Ble(board.ble, { name: "x", service: "ff00", characteristics: { note: text, other } });
const program = new Program(board, {
  state: { name: "-" as string, count: 0, go: false },
  devices: { ble },
});
const { state } = program;
const { note } = ble.chars;
const same = (value: string): string => value;
const read = (): string => note.get();
program.spawn(async () => {
  const started = await ble.startAdvertising();
  if (!started.ok) log(started.error);
});
${body}
`;
}

async function codes(body: string, heapBytes?: number) {
  const { diagnostics } = await compile({
    board: "esp32-c3",
    source: app(body),
    ...(heapBytes !== undefined && { heapBytes }),
  });
  return diagnostics.map(({ code }) => code);
}

function task(body: string): string {
  return `program.spawn(async () => { ${body} });`;
}

const KEPT = [
  ["in the state", task("state.name = note.get();")],
  ["in the state, through a function", task("state.name = same(read());")],
  ["from a write in the state", "program.on(note.write, (value) => { state.name = value; });"],
  [
    "until the next read",
    task('const a = note.get(); const b = note.get(); log(a === b ? "" : a);'),
  ],
  ["while a function reads it", task("const a = note.get(); log(read()); log(a);")],
  [
    "from one round to the next",
    task(`let prev = ""; for (;;) {
      const now = note.get(); if (now !== prev) log(now); prev = now; await sleep(ms(5));
    }`),
  ],
  [
    "while another task can read it",
    `${task("const a = note.get(); await sleep(ms(5)); log(a);")}
     program.every(ms(1), () => log(note.get()));`,
  ],
  [
    "while a condition can read it",
    `${task("const a = note.get(); await sleep(ms(5)); log(a);")}
     program.when(() => note.get() === "on", () => log("on"));`,
  ],
  [
    "while the condition of another task reads it",
    `${task("const a = note.get(); await sleep(ms(5)); log(a);")}
     ${task('await program.until(() => note.get() === "on"); log("on");')}`,
  ],
  [
    "while a condition of the same task reads it",
    task('const a = note.get(); await program.until(() => note.get() === "on"); log(a);'),
  ],
] as const;

test.each(KEPT)("without a heap, the text of a characteristic cannot stay %s", async (_, body) => {
  expect(new Set(await codes(body))).toEqual(new Set(["BORROWED_TEXT"]));
});

test.each(KEPT)("with a heap, the text of a characteristic can stay %s", async (_, body) => {
  expect(await codes(body, 4096)).toEqual([]);
});

test.each([
  ["used at once", task('log(note.get()); if (note.get() === "on") state.go = true;')],
  ["compared before it is kept", task('state.name = note.get() === "on" ? "on" : "off";')],
  [
    "named until the next read",
    task("const a = note.get(); log(a); const b = note.get(); log(b);"),
  ],
  [
    "kept while another one is read",
    task("const a = note.get(); log(ble.chars.other.get()); log(a);"),
  ],
  ["kept during a pause", task("const a = note.get(); await sleep(ms(5)); log(a);")],
  [
    "kept before the same task waits for the next one",
    task(
      'const a = note.get(); await sleep(ms(5)); log(a); await program.until(() => note.get() === "on");',
    ),
  ],
  [
    "kept by an async handler of its writes",
    `program.on(note.write, async (value) => { await sleep(ms(5)); log(note.get()); log(value); });`,
  ],
])("without a heap, the text of a characteristic can be %s", async (_, body) => {
  expect(await codes(body)).toEqual([]);
});

test("without a heap, the text of a write cannot go to another task", async () => {
  const body = `const texts = new Channel<string, 2>(2);
    program.on(note.write, (value) => { if (!texts.trySend(value)) log("full"); });
    ${task("log(await texts.recv());")}`;
  expect(await codes(body)).toEqual(["BORROWED_TEXT"]);
});

test("with a heap, kept texts of a characteristic stay as they were", async () => {
  const body = `
    const seen: string[] = [];
    program.on(note.write, (value) => {
      state.count += 1;
      if (state.count === 1) state.name = value;
      seen.push(note.get());
    });
    ${task(`
      await program.until(() => state.count === 1);
      const before = note.get();
      await program.until(() => state.count === 2);
      const now = note.get();
      log(\`\${before} \${now} \`);
      log(before === now ? "same " : "changed ");
      log(\`\${before}>\${now} \${seen.join(",")} \${state.name} \`);
    `)}`;
  await execute({ harness: HARNESS, board: "esp32-c3", heapBytes: 4096, source: app(body) });
});

test("with a heap, a program that builds no strings copies the texts that it keeps", async () => {
  const body = task(`
    await sleep(ms(5));
    const first = note.get();
    state.name = first;
    await sleep(ms(10));
    const now = note.get();
    log(first); log(" "); log(now); log(first === now ? " same " : " changed ");
    log(state.name); log(">"); log(now); log(" ");
    log(first); log(","); log(now); log(" "); log(state.name); log(" ");
  `);
  await execute({ harness: HARNESS, board: "esp32-c3", heapBytes: 4096, source: app(body) });
});
